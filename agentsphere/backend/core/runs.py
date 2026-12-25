"""Background runs per workspace, with live fan-out to every open socket.

A run is an asyncio task owned by its workspace's channel, not by the
socket that started it. So a run keeps going when the tab closes, a second
tab sees the same live stream, a reconnecting tab is replayed everything it
missed (statuses, activity and the text streamed so far), and a run can be
stopped from any tab.
"""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Awaitable, Callable, Optional

logger = logging.getLogger(__name__)

Send = Callable[[dict], Awaitable[None]]

MAX_EVENTS = 600
MAX_LIVE_CHARS = 200_000
MAX_REPLAY_FIELD_CHARS = 16_384
SUBSCRIBER_QUEUE_SIZE = 256
TERMINAL_STATUSES = ("completed", "error", "cancelled")


def now_ms() -> int:
    return int(time.time() * 1000)


def _surrogate_safe(text: str) -> str:
    return text.encode("utf-8", "replace").decode("utf-8")


def _compact_for_replay(event: dict) -> dict:
    """Return a copy suitable for the retained replay buffer, dropping huge
    artifact payloads so memory stays bounded while live subscribers still
    receive the full event."""
    compact = dict(event)
    if compact.get("type") == "NODE_UPDATE":
        for field in ("artifact", "specialist_output"):
            val = compact.get(field)
            if isinstance(val, str) and len(val) > MAX_REPLAY_FIELD_CHARS:
                compact.pop(field, None)
                compact[f"{field}_truncated"] = True
    return compact


class RunChannel:
    def __init__(self, workspace_id: str):
        self.workspace_id = workspace_id
        self.subscribers: set[Send] = set()
        self._queues: dict[Send, asyncio.Queue[Optional[dict]]] = {}
        self._writer_tasks: dict[Send, asyncio.Task] = {}
        self.task: Optional[asyncio.Task] = None
        self.seq: int = 0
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

    def clear_replay(self) -> None:
        self.events.clear()
        self.live_text.clear()
        self.running_nodes.clear()

    def begin(self) -> None:
        self.clear_replay()
        self.started_at = now_ms()

    def _record(self, event: dict) -> None:
        etype = event.get("type")
        node = event.get("node")
        if etype == "NODE_STREAM":
            if not node:
                return
            if event.get("reset"):
                self.live_text.pop(node, None)
            else:
                merged = self.live_text.get(node, "") + (event.get("delta") or "")
                if len(merged) > MAX_LIVE_CHARS:
                    merged = merged[:MAX_LIVE_CHARS]
                self.live_text[node] = _surrogate_safe(merged)
            return
        if etype == "NODE_UPDATE":
            status = event.get("status")
            if status == "running":
                if node:
                    self.running_nodes.add(node)
            else:
                if node:
                    self.running_nodes.discard(node)
                    if status in TERMINAL_STATUSES:
                        self.live_text.pop(node, None)
        elif etype == "RUN_STATUS" and event.get("status") in TERMINAL_STATUSES:
            self.running_nodes.clear()
            self.live_text.clear()
        self.events.append(_compact_for_replay(event))
        if len(self.events) > MAX_EVENTS:
            # Drop the oldest activity notes first; statuses matter more.
            for i, ev in enumerate(self.events):
                if ev.get("type") == "NODE_ACTIVITY":
                    del self.events[i]
                    break
            else:
                del self.events[0]

    def _drop_queued_subscriber(self, send: Send, *, cancel_writer: bool = True) -> None:
        self._queues.pop(send, None)
        self.subscribers.discard(send)
        writer = self._writer_tasks.pop(send, None)
        if cancel_writer and writer is not None and not writer.done() and writer is not asyncio.current_task():
            writer.cancel()

    def unsubscribe(self, send: Send) -> None:
        if send in self._queues or send in self._writer_tasks:
            self._drop_queued_subscriber(send, cancel_writer=True)
        else:
            self.subscribers.discard(send)

    async def subscribe_with_replay(self, send: Send) -> tuple[Send, asyncio.Task]:
        """Register a bounded per-subscriber queue BEFORE capturing the replay
        snapshot so no events are lost between replay and live subscription and
        slow clients never block the run task."""
        queue: asyncio.Queue[Optional[dict]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE_SIZE)
        # No await between registering the queue and taking the snapshot.
        self._queues[send] = queue
        self.subscribers.add(send)
        snapshot_seq = self.seq
        snapshot = self.replay()

        async def _writer() -> None:
            try:
                for ev in snapshot:
                    await send(ev)
                while True:
                    item = await queue.get()
                    if item is None:
                        break
                    if item.get("seq", 0) <= snapshot_seq:
                        continue
                    await send(item)
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
            finally:
                self._drop_queued_subscriber(send, cancel_writer=False)

        task = asyncio.create_task(_writer(), name=f"ws-writer:{self.workspace_id}")
        self._writer_tasks[send] = task
        return send, task

    async def publish(self, event: dict) -> None:
        ev = dict(event)
        ev.setdefault("ts", now_ms())
        self.seq += 1
        ev["seq"] = self.seq
        self._record(ev)

        # Non-blocking fan-out to queued subscribers.
        for send, queue in list(self._queues.items()):
            try:
                queue.put_nowait(ev)
            except asyncio.QueueFull:
                logger.warning("Dropping slow subscriber on workspace '%s' (queue full)", self.workspace_id)
                self._drop_queued_subscriber(send, cancel_writer=True)

        # Legacy direct subscribers (not registered via subscribe_with_replay).
        for send in list(self.subscribers):
            if send in self._queues:
                continue
            try:
                await send(ev)
            except Exception:
                self.subscribers.discard(send)

    def replay(self) -> list[dict]:
        """Everything a socket that joins mid-run needs to catch up."""
        out = [dict(e, replay=True) for e in self.events]
        ts = now_ms()
        for node, text in self.live_text.items():
            if text:
                out.append({"type": "NODE_STREAM", "node": node, "delta": text, "replay": True, "ts": ts})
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
        task = ch.task
        task.cancel()
        try:
            await asyncio.wait_for(task, timeout=10.0)
        except asyncio.CancelledError:
            cur = asyncio.current_task()
            if cur is not None and cur.cancelling():
                raise
        except asyncio.TimeoutError:
            logger.warning("Timed out cancelling run for workspace '%s'", workspace_id)
        except Exception:
            pass
        return True

    def release(self, workspace_id: str) -> None:
        """Forget an idle channel nobody is watching."""
        ch = self._channels.get(workspace_id)
        if ch and not ch.running and not ch.subscribers:
            del self._channels[workspace_id]

    async def shutdown(self) -> None:
        await asyncio.gather(
            *(self.cancel(ws_id) for ws_id in list(self._channels)),
            return_exceptions=True,
        )


runs = RunManager()
