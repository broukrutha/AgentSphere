"""Background runs per workspace, with live fan-out to every open socket.

A run is an asyncio task owned by its workspace's channel, not by the
socket that started it. So a run keeps going when the tab closes, a second
tab sees the same live stream, a reconnecting tab is handed everything it
missed (statuses, activity and the text streamed so far) in one message, and
a run can be stopped from any tab.
"""
from __future__ import annotations

import asyncio
import time
from typing import Awaitable, Callable, Optional

Send = Callable[[dict], Awaitable[None]]

MAX_EVENTS = 600


def now_ms() -> int:
    return int(time.time() * 1000)


class RunChannel:
    def __init__(self, workspace_id: str):
        self.workspace_id = workspace_id
        self.subscribers: set[Send] = set()
        # A second tab must see the first tab's decision after a checkpoint read.
        # Only the short command handlers take this lock, never model execution.
        self.commands = asyncio.Lock()
        self.task: Optional[asyncio.Task] = None
        self.events: list[dict] = []
        self.live_text: dict[str, str] = {}
        # Nodes that are working or waiting for approval.
        self.open_nodes: set[str] = set()
        # The saved state `events` continue from: None when they hold the
        # whole run, set when a run is picked up again after a restart.
        self.base: Optional[dict] = None
        # Per-run bookkeeping shared by every socket (and kept across reconnects).
        self.state: dict = self.fresh_state()

    @staticmethod
    def fresh_state() -> dict:
        return {
            "plan_steps": 0,
            "current_node": "orchestrator",
            "pausing": False,       # announcing a question; the task is about to end
            "finished": False,      # the result has been announced
            # Time spent working, without the time a question waited for you.
            "worked_ms": 0,
            "resumed_at": None,
        }

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def begin(self) -> None:
        self.events.clear()
        self.live_text.clear()
        self.open_nodes.clear()
        self.base = None

    # --- The clock ------------------------------------------------------------

    def start_clock(self) -> None:
        self.state["resumed_at"] = time.perf_counter()

    def stop_clock(self) -> int:
        self.state["worked_ms"] = self.elapsed_ms()
        self.state["resumed_at"] = None
        return self.state["worked_ms"]

    def elapsed_ms(self) -> int:
        since = self.state["resumed_at"]
        extra = (time.perf_counter() - since) * 1000 if since is not None else 0
        return int(self.state["worked_ms"] + extra)

    # --- Events ---------------------------------------------------------------

    def _record(self, event: dict) -> None:
        etype = event.get("type")
        node = event.get("node")
        if etype == "NODE_STREAM":
            if event.get("reset"):
                self.live_text.pop(node, None)
            else:
                self.live_text[node] = self.live_text.get(node, "") + (event.get("delta") or "")
            return
        if etype == "NODE_UPDATE":
            status = event.get("status")
            if status in ("running", "pending"):
                self.open_nodes.add(node)
            else:
                self.open_nodes.discard(node)
                self.live_text.pop(node, None)
        self.events.append(event)
        if len(self.events) > MAX_EVENTS:
            # Drop the oldest activity notes first; statuses matter more.
            for i, ev in enumerate(self.events):
                if ev.get("type") == "NODE_ACTIVITY":
                    del self.events[i]
                    break
            else:
                del self.events[0]

    async def publish(self, event: dict) -> None:
        event.setdefault("ts", now_ms())
        self._record(event)
        for send in list(self.subscribers):
            try:
                await send(event)
            except Exception:
                self.subscribers.discard(send)

    def replay(self) -> list[dict]:
        """Everything a socket that joins mid-run needs to catch up."""
        out = [dict(e, replay=True) for e in self.events]
        for node, text in self.live_text.items():
            if text:
                out.append({"type": "NODE_STREAM", "node": node, "delta": text, "replay": True, "ts": now_ms()})
        return out

    def snapshot(self) -> dict:
        """The REHYDRATE_STATE message for a run in flight: what was there when
        it (re)started, and everything it has reported since."""
        base = self.base or {"timeline": [], "values": {}}
        said = [e["status"] for e in self.events if e.get("type") == "RUN_STATUS"]
        return {
            **base,
            "type": "REHYDRATE_STATE",
            # The end of a run is announced a moment before its task is done.
            "status": said[-1] if said else "running",
            "pending_approval_nodes": [],
            "elapsed_ms": self.elapsed_ms(),
            "events": self.replay(),
        }


class Relay:
    """One socket's subscription. It is held back until the socket has been
    told how things stand, so an event published in between arrives after the
    snapshot, instead of being lost or overtaking it."""

    def __init__(self, channel: RunChannel, send: Send):
        self._channel = channel
        self._send = send
        self._held: Optional[list[dict]] = []
        channel.subscribers.add(self)

    async def __call__(self, event: dict) -> None:
        if self._held is not None:
            self._held.append(event)
        else:
            await self._send(event)

    async def catch_up(self, saved_state: Callable[[], Awaitable[dict]]) -> None:
        """Send the state of the workspace, then let events through."""
        channel = self._channel
        try:
            state = None
            while not channel.running:
                self._held = []
                state = await saved_state()
                # A run moved while the state was loading: load it again.
                if not self._held:
                    break
            if channel.running:
                state = channel.snapshot()
            # No await since the state was taken: what is held is in it.
            self._held = []
            await self._send(state)
            while self._held:
                await self._send(self._held.pop(0))
        finally:
            self._held = None

    def close(self) -> None:
        self._held = None
        self._channel.subscribers.discard(self)


class RunManager:
    def __init__(self) -> None:
        self._channels: dict[str, RunChannel] = {}

    def channel(self, workspace_id: str) -> RunChannel:
        ch = self._channels.get(workspace_id)
        if ch is None:
            ch = self._channels[workspace_id] = RunChannel(workspace_id)
        return ch

    def get(self, workspace_id: str) -> Optional[RunChannel]:
        return self._channels.get(workspace_id)

    def is_running(self, workspace_id: str) -> bool:
        ch = self._channels.get(workspace_id)
        return ch is not None and ch.running

    def start(self, workspace_id: str, factory: Callable[[RunChannel], Awaitable[None]], *, fresh: bool) -> bool:
        """Start factory(channel) as the workspace's run. False if one is running."""
        ch = self.channel(workspace_id)
        if ch.running:
            return False
        if fresh:
            ch.begin()
            ch.state = RunChannel.fresh_state()
        ch.task = asyncio.create_task(factory(ch), name=f"run:{workspace_id}")
        # A run whose tabs all closed is forgotten once it finishes.
        ch.task.add_done_callback(lambda _t, ws=workspace_id: self.release(ws))
        return True

    async def cancel(self, workspace_id: str) -> bool:
        ch = self._channels.get(workspace_id)
        if not ch or not ch.running:
            return False
        ch.task.cancel()
        try:
            await ch.task
        except BaseException:
            pass
        return True

    def release(self, workspace_id: str) -> None:
        """Forget an idle channel nobody is watching."""
        ch = self._channels.get(workspace_id)
        if ch and not ch.running and not ch.subscribers:
            del self._channels[workspace_id]

    async def shutdown(self) -> None:
        for ws_id in list(self._channels):
            await self.cancel(ws_id)


runs = RunManager()
