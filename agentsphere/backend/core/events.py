"""Live events from inside graph nodes: streamed text and progress notes.

Nodes call `emit()` / `activity()` / `DeltaStream`; LangGraph delivers the
events to `graph.astream(..., stream_mode=["updates", "custom"])`, and
main.py forwards them over the WebSocket. Outside a graph run (unit tests,
scripts) every call is a silent no-op.
"""
from __future__ import annotations

import asyncio
import time
from contextvars import ContextVar
from typing import Optional

_node: ContextVar[Optional[str]] = ContextVar("agentsphere_node", default=None)


def bind(node: str):
    """Attribute events emitted in this context (and its child tasks) to node."""
    return _node.set(node)


def unbind(token) -> None:
    _node.reset(token)


def current_node() -> Optional[str]:
    return _node.get()


def _writer():
    try:
        from langgraph.config import get_stream_writer

        return get_stream_writer()
    except Exception:
        return None


def emit(event: dict) -> None:
    event = dict(event)
    if not event.get("node"):
        event["node"] = _node.get()
    if not event.get("node"):
        return
    writer = _writer()
    if writer is None:
        return
    try:
        writer(event)
    except Exception:
        pass


def activity(label: str, *, phase: str = "work", **extra) -> None:
    """A short, human-readable progress note ("Searching: ...")."""
    emit({"kind": "activity", "phase": phase, "label": label, **extra})


async def model_event(event: dict) -> None:
    """Adapter for core.llm.chat(on_event=...)."""
    kind = event.get("kind")
    if kind == "reset":
        emit({"kind": "reset", "reason": event.get("reason")})
        return
    labels = {
        "model": "Answering with {model}",
        "fallback": "Switched to {model} ({reason})",
        "retry": "Retrying {model} after {reason}",
    }
    template = labels.get(kind)
    label = event.get("label") or (template.format(**{"model": "", "reason": "", **event}) if template else kind)
    emit({"kind": "activity", "phase": kind or "model", "label": label,
          **{k: v for k, v in event.items() if k in {"model", "provider", "reason", "delay_ms", "substituted"}}})


class DeltaStream:
    """Batches streamed text so the socket carries ~20 small messages a second
    per agent instead of one per token. Text that arrives just before the
    model pauses is still flushed within `interval`, so nothing sits unseen."""

    def __init__(self, interval: float = 0.05, max_chars: int = 480):
        self.interval = interval
        self.max_chars = max_chars
        self._buf: list[str] = []
        self._size = 0
        self._last = time.monotonic()
        self._timer: Optional[asyncio.TimerHandle] = None
        self._closed = False
        self.total_chars = 0

    async def __call__(self, text: str) -> None:
        if not text or self._closed:
            return
        self._buf.append(text)
        self._size += len(text)
        self.total_chars += len(text)
        waited = time.monotonic() - self._last
        if self._size >= self.max_chars or waited >= self.interval:
            self.flush()
        elif self._timer is None:
            # Context (graph writer, node binding) is copied into the callback.
            self._timer = asyncio.get_running_loop().call_later(max(0.0, self.interval - waited), self.flush)

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def flush(self) -> None:
        self._cancel_timer()
        if self._closed:
            return
        if self._buf:
            emit({"kind": "delta", "text": "".join(self._buf)})
            self._buf.clear()
            self._size = 0
        self._last = time.monotonic()

    def reset(self, reason: str = "") -> None:
        self._cancel_timer()
        self._buf.clear()
        self._size = 0
        if not self._closed:
            emit({"kind": "reset", "reason": reason})

    def close(self, *, flush: bool = False) -> None:
        """Cancel any pending timer and prevent any further flushes."""
        if flush and not self._closed:
            self.flush()
        self._closed = True
        self._cancel_timer()
        self._buf.clear()
        self._size = 0
