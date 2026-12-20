"""Background runs per workspace, with live fan-out to every open socket.

A run is an asyncio task owned by its workspace's channel, not by the
socket that started it. So a run keeps going when the tab closes, a second
tab sees the same live stream, a reconnecting tab is replayed everything it
missed (statuses, activity and the text streamed so far), and a run can be
stopped from any tab.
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
        self.task: Optional[asyncio.Task] = None
        self.events: list[dict] = []
        self.live_text: dict[str, str] = {}
        self.running_nodes: set[str] = set()
        self.started_at: Optional[int] = None
        # Per-run bookkeeping shared by every socket (and kept across reconnects).
        self.state: dict = self.fresh_state()

    @staticmethod
    def fresh_state() -> dict:
        return {
            "collected_names": [],
            "collected_outputs": [],
            "current_depth": 1,
            "current_node": "orchestrator",
            "run_start": time.perf_counter(),
        }

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def begin(self) -> None:
        self.events.clear()
        self.live_text.clear()
        self.running_nodes.clear()
        self.started_at = now_ms()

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
            if status == "running":
                self.running_nodes.add(node)
            else:
                self.running_nodes.discard(node)
                if status in ("completed", "error", "cancelled"):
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
