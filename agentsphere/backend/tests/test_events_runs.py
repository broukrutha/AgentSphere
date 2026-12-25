"""Live node events, stream batching and the per-workspace run manager."""
import asyncio

import pytest

from core import events
from core.runs import MAX_EVENTS, RunChannel, RunManager


@pytest.fixture
def emitted(monkeypatch):
    captured = []
    monkeypatch.setattr(events, "_writer", lambda: captured.append)
    return captured


# --- events ---------------------------------------------------------------------------

def test_emit_is_a_no_op_outside_a_node(emitted):
    events.emit({"kind": "activity", "label": "x"})
    assert emitted == []


def test_emit_is_a_no_op_outside_a_graph(monkeypatch):
    monkeypatch.setattr(events, "_writer", lambda: None)
    token = events.bind("coder")
    try:
        events.activity("still fine")        # must not raise
    finally:
        events.unbind(token)


def test_bound_node_is_attached_and_explicit_node_wins(emitted):
    token = events.bind("coder")
    try:
        assert events.current_node() == "coder"
        events.activity("Working", phase="tool", tool="fs__read")
        events.emit({"kind": "activity", "label": "other", "node": "qa_reviewer"})
    finally:
        events.unbind(token)
    assert events.current_node() is None
    assert emitted[0] == {"kind": "activity", "phase": "tool", "label": "Working", "tool": "fs__read", "node": "coder"}
    assert emitted[1]["node"] == "qa_reviewer"


def test_a_broken_writer_never_breaks_the_agent(monkeypatch):
    def broken(event):
        raise RuntimeError("socket gone")

    monkeypatch.setattr(events, "_writer", lambda: broken)
    token = events.bind("coder")
    try:
        events.activity("x")
    finally:
        events.unbind(token)


def test_model_events_become_readable_activity(emitted):
    token = events.bind("strategist")
    try:
        for e in ({"kind": "model", "model": "groq:llama-3.3-70b-versatile", "provider": "groq"},
                  {"kind": "retry", "model": "groq:x", "reason": "rate_limit", "delay_ms": 600},
                  {"kind": "fallback", "model": "gemini:gemini-flash-latest", "reason": "unavailable"},
                  {"kind": "notice", "label": "groq:x cannot call tools; answering without them."},
                  {"kind": "reset", "reason": "timeout"}):
            asyncio.run(events.model_event(e))
    finally:
        events.unbind(token)
    labels = [e.get("label") for e in emitted]
    assert labels[:4] == [
        "Answering with groq:llama-3.3-70b-versatile",
        "Retrying groq:x after rate_limit",
        "Switched to gemini:gemini-flash-latest (unavailable)",
        "groq:x cannot call tools; answering without them.",
    ]
    assert emitted[1]["delay_ms"] == 600
    assert emitted[4] == {"kind": "reset", "reason": "timeout", "node": "strategist"}


# --- DeltaStream ------------------------------------------------------------------------

def test_delta_stream_batches_by_size(emitted):
    async def go():
        token = events.bind("coder")
        try:
            ds = events.DeltaStream(interval=60, max_chars=10)
            for piece in ("abc", "def", "ghij", "k"):
                await ds(piece)
            ds.flush()
            return ds.total_chars
        finally:
            events.unbind(token)

    assert asyncio.run(go()) == 11
    assert [e["text"] for e in emitted] == ["abcdefghij", "k"]


def test_delta_stream_flushes_on_timer_deterministically(emitted, monkeypatch):
    async def go():
        scheduled = []

        class FakeHandle:
            def __init__(self, cb):
                self.cb = cb
                self.cancelled = False

            def cancel(self):
                self.cancelled = True

        loop = asyncio.get_running_loop()
        orig_call_later = loop.call_later

        def fake_call_later(delay, cb, *args):
            handle = FakeHandle(lambda: cb(*args))
            scheduled.append((delay, handle))
            return handle

        monkeypatch.setattr(loop, "call_later", fake_call_later)
        token = events.bind("coder")
        try:
            ds = events.DeltaStream(interval=10.0, max_chars=1000)
            await ds("first")          # buffered and scheduled
            assert emitted == []
            assert len(scheduled) == 1
            scheduled[0][1].cb()       # fire the scheduled callback deterministically
            assert [e["text"] for e in emitted] == ["first"]
            await ds("")               # empty chunks are ignored
            ds.close()
        finally:
            monkeypatch.setattr(loop, "call_later", orig_call_later)
            events.unbind(token)

    asyncio.run(go())


def test_delta_stream_reset_and_close_cancel_pending_timer(emitted):
    async def go():
        token = events.bind("coder")
        try:
            ds = events.DeltaStream(interval=60.0, max_chars=1000)
            await ds("thinking out loud")
            timer = ds._timer
            assert timer is not None and not timer.cancelled()
            ds.reset("tool_round")
            assert timer.cancelled()
            assert ds._timer is None

            await ds("more")
            timer2 = ds._timer
            assert timer2 is not None and not timer2.cancelled()
            ds.close()
            assert timer2.cancelled()
            await ds("after close")
            ds.flush()
            ds.reset("ignored")
        finally:
            events.unbind(token)

    asyncio.run(go())
    assert emitted == [{"kind": "reset", "reason": "tool_round", "node": "coder"}]


# --- RunChannel -------------------------------------------------------------------------

def test_channel_records_statuses_and_live_text():
    ch = RunChannel("w")
    ch.begin()

    async def go():
        await ch.publish({"type": "NODE_UPDATE", "node": "coder", "status": "running"})
        await ch.publish({"type": "NODE_STREAM", "node": "coder", "delta": "Hel"})
        await ch.publish({"type": "NODE_STREAM", "node": "coder", "delta": "lo"})
        await ch.publish({"type": "NODE_STREAM", "node": "qa_reviewer", "delta": "gone"})
        await ch.publish({"type": "NODE_STREAM", "node": "qa_reviewer", "reset": True})

    asyncio.run(go())
    assert ch.running_nodes == {"coder"}
    assert ch.live_text == {"coder": "Hello"}
    assert [e["type"] for e in ch.events] == ["NODE_UPDATE"]     # text is kept apart, not as events
    replay = ch.replay()
    assert all(e["replay"] for e in replay)
    assert replay[-1]["delta"] == "Hello" and replay[-1]["node"] == "coder"

    asyncio.run(ch.publish({"type": "NODE_UPDATE", "node": "coder", "status": "completed"}))
    assert ch.running_nodes == set() and ch.live_text == {}


def test_channel_seq_no_mutation_compaction_and_terminal_cleanup():
    from core import runs as runs_mod

    ch = RunChannel("w")
    live_got = []

    async def listener(ev):
        live_got.append(ev)

    ch.subscribers.add(listener)
    big = "A" * (runs_mod.MAX_REPLAY_FIELD_CHARS + 100)
    raw = {"type": "NODE_UPDATE", "node": "coder", "status": "running", "artifact": big}

    async def go():
        await ch.publish(raw)
        assert "seq" not in raw and "ts" not in raw  # caller dict not mutated
        assert live_got[0]["artifact"] == big        # live subscriber gets full payload
        assert live_got[0]["seq"] == 1
        assert "artifact" not in ch.events[0]
        assert ch.events[0]["artifact_truncated"] is True

        await ch.publish({"type": "NODE_UPDATE", "status": "running"})  # missing node ignored safely
        assert ch.running_nodes == {"coder"}
        await ch.publish({"type": "NODE_STREAM", "node": "coder", "delta": "x" * (runs_mod.MAX_LIVE_CHARS + 50)})
        assert len(ch.live_text["coder"]) == runs_mod.MAX_LIVE_CHARS
        await ch.publish({"type": "RUN_STATUS", "status": "cancelled"})
        assert ch.running_nodes == set() and ch.live_text == {}

        prev_seq = ch.seq
        ch.clear_replay()
        assert ch.events == [] and ch.seq == prev_seq

    asyncio.run(go())


def test_channel_subscribe_with_replay_has_no_gaps_or_dups_and_drops_slow_client():
    from core import runs as runs_mod

    ch = RunChannel("w")
    got = []

    async def good(ev):
        got.append(ev)

    async def go():
        await ch.publish({"type": "NODE_UPDATE", "node": "orchestrator", "status": "completed"})
        await ch.publish({"type": "NODE_STREAM", "node": "coder", "delta": "ab"})
        _, writer = await ch.subscribe_with_replay(good)
        await ch.publish({"type": "NODE_UPDATE", "node": "coder", "status": "completed"})
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        ch.unsubscribe(good)
        await writer

        seqs = [e.get("seq") for e in got if not e.get("replay")]
        assert seqs == [3]
        assert [e["type"] for e in got] == ["NODE_UPDATE", "NODE_STREAM", "NODE_UPDATE"]

        # Slow subscriber whose bounded queue overflows is dropped without blocking publish().
        gate = asyncio.Event()

        async def slow(_ev):
            await gate.wait()

        _, slow_writer = await ch.subscribe_with_replay(slow)
        for i in range(runs_mod.SUBSCRIBER_QUEUE_SIZE + 10):
            await ch.publish({"type": "NODE_ACTIVITY", "node": "coder", "label": str(i)})
        assert slow not in ch.subscribers
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await slow_writer

    asyncio.run(go())


def test_channel_fans_out_and_drops_dead_subscribers():
    ch = RunChannel("w")
    got = []

    async def good(event):
        got.append(event)

    async def dead(event):
        raise RuntimeError("closed")

    ch.subscribers.update({good, dead})
    asyncio.run(ch.publish({"type": "RUN_STATUS", "status": "running"}))
    assert got and isinstance(got[0]["ts"], int)
    assert ch.subscribers == {good}


def test_channel_caps_history_dropping_activity_first():
    ch = RunChannel("w")

    async def go():
        await ch.publish({"type": "NODE_UPDATE", "node": "orchestrator", "status": "completed"})
        for i in range(MAX_EVENTS + 5):
            await ch.publish({"type": "NODE_ACTIVITY", "node": "coder", "label": str(i)})

    asyncio.run(go())
    assert len(ch.events) == MAX_EVENTS
    assert ch.events[0]["type"] == "NODE_UPDATE"


# --- RunManager -------------------------------------------------------------------------

def test_one_run_per_workspace_and_cancel():
    mgr = RunManager()

    async def go():
        started = asyncio.Event()
        cancelled = []

        async def job(ch):
            started.set()
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                cancelled.append(ch.workspace_id)
                raise

        assert mgr.start("w", job, fresh=True) is True
        assert mgr.start("w", job, fresh=True) is False         # already running
        await started.wait()
        assert mgr.get("w").running
        assert await mgr.cancel("w") is True
        assert await mgr.cancel("w") is False                   # nothing left to stop
        assert await mgr.cancel("unknown") is False
        return cancelled

    assert asyncio.run(go()) == ["w"]


def test_cancel_propagates_when_caller_is_cancelled():
    mgr = RunManager()

    async def go():
        started = asyncio.Event()
        release = asyncio.Event()

        async def stubborn(_ch):
            started.set()
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                await release.wait()
                raise

        mgr.start("w", stubborn, fresh=True)
        await started.wait()
        canceller = asyncio.create_task(mgr.cancel("w"))
        await asyncio.sleep(0)
        canceller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await canceller
        release.set()
        await asyncio.sleep(0)

    asyncio.run(go())


def test_fresh_start_clears_history_but_resume_keeps_it():
    mgr = RunManager()

    async def go():
        ch = mgr.channel("w")
        ch.subscribers.add(lambda e: asyncio.sleep(0))            # keep the channel alive

        async def job(c):
            await c.publish({"type": "NODE_UPDATE", "node": "coder", "status": "pending"})

        mgr.start("w", job, fresh=True)
        await ch.task
        ch.state["collected_names"].append("strategist")
        mgr.start("w", job, fresh=False)
        await ch.task
        assert len(ch.events) == 2 and ch.state["collected_names"] == ["strategist"]
        mgr.start("w", job, fresh=True)
        await ch.task
        assert len(ch.events) == 1 and ch.state["collected_names"] == []

    asyncio.run(go())


def test_finished_runs_without_viewers_are_released():
    mgr = RunManager()

    async def go():
        async def job(c):
            await asyncio.sleep(0)

        mgr.start("w", job, fresh=True)
        await mgr.get("w").task
        await asyncio.sleep(0)            # let the done-callback run
        assert mgr.get("w") is None

        ch = mgr.channel("v")
        ch.subscribers.add(object())
        mgr.release("v")
        assert mgr.get("v") is ch         # still watched: kept

    asyncio.run(go())


def test_shutdown_cancels_everything():
    mgr = RunManager()

    async def go():
        async def job(c):
            await asyncio.sleep(10)

        for ws in ("a", "b"):
            mgr.channel(ws).subscribers.add(object())
            mgr.start(ws, job, fresh=True)
        await asyncio.sleep(0)
        await mgr.shutdown()
        return [mgr.get(ws).running for ws in ("a", "b")]

    assert asyncio.run(go()) == [False, False]
