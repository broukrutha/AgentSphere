"""Live node events, stream batching and the per-workspace run manager."""
import asyncio

import pytest

from core import events
from core.runs import MAX_EVENTS, Relay, RunChannel, RunManager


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


def test_delta_stream_flushes_text_left_before_a_pause(emitted):
    async def go():
        token = events.bind("coder")
        try:
            ds = events.DeltaStream(interval=0.02, max_chars=1000)
            await ds("first")          # within the interval of creation: buffered
            assert emitted == []
            await asyncio.sleep(0.06)  # model pauses; the timer flushes anyway
            assert [e["text"] for e in emitted] == ["first"]
            await ds("")               # empty chunks are ignored
        finally:
            events.unbind(token)

    asyncio.run(go())


def test_delta_stream_reset_drops_the_buffer_and_cancels_the_timer(emitted):
    async def go():
        token = events.bind("coder")
        try:
            ds = events.DeltaStream(interval=0.02, max_chars=1000)
            await ds("thinking out loud")
            ds.reset("tool_round")
            await asyncio.sleep(0.05)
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
    assert ch.open_nodes == {"coder"}
    assert ch.live_text == {"coder": "Hello"}
    assert [e["type"] for e in ch.events] == ["NODE_UPDATE"]     # text is kept apart, not as events
    replay = ch.replay()
    assert all(e["replay"] for e in replay)
    assert replay[-1]["delta"] == "Hello" and replay[-1]["node"] == "coder"

    asyncio.run(ch.publish({"type": "NODE_UPDATE", "node": "coder", "status": "completed"}))
    assert ch.open_nodes == set() and ch.live_text == {}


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


def test_events_published_while_a_tab_is_loading_arrive_after_its_state():
    ch = RunChannel("w")
    got = []

    async def send(event):
        got.append(event)

    async def go():
        loads = []

        async def saved_state():
            loads.append(1)
            if len(loads) == 1:
                # A whole run passes while the first load is under way.
                await ch.publish({"type": "RUN_STATUS", "status": "completed"})
            return {"type": "REHYDRATE_STATE", "loads": len(loads)}

        relay = Relay(ch, send)
        await relay.catch_up(saved_state)
        await ch.publish({"type": "RUN_STATUS", "status": "running"})
        relay.close()
        await ch.publish({"type": "RUN_STATUS", "status": "paused"})

    asyncio.run(go())
    # The state loaded before the run ended is not used, nor is its event repeated.
    assert [e.get("loads") or e["status"] for e in got] == [2, "running"]


def test_a_tab_joining_a_run_in_flight_gets_a_snapshot_then_the_rest():
    ch = RunChannel("w")
    got = []

    async def go():
        gate = asyncio.Event()
        ch.task = asyncio.create_task(gate.wait())
        await ch.publish({"type": "NODE_UPDATE", "node": "coder", "status": "running"})

        async def send(event):
            got.append(event)
            if len(got) == 1:       # published while the snapshot is being sent
                await ch.publish({"type": "NODE_STREAM", "node": "coder", "delta": "Hi"})

        async def never():
            raise AssertionError("the checkpoint is not needed")

        await Relay(ch, send).catch_up(never)
        gate.set()
        await ch.task

    asyncio.run(go())
    assert got[0]["status"] == "running" and [e["node"] for e in got[0]["events"]] == ["coder"]
    assert got[1]["delta"] == "Hi" and len(got) == 2


def test_the_clock_leaves_out_the_time_a_question_waited(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("core.runs.time.perf_counter", lambda: now[0])
    ch = RunChannel("w")
    ch.start_clock()
    now[0] += 2
    assert ch.stop_clock() == 2000
    now[0] += 60
    ch.start_clock()
    now[0] += 1
    assert ch.elapsed_ms() == 3000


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


def test_fresh_start_clears_history_but_resume_keeps_it():
    mgr = RunManager()

    async def go():
        ch = mgr.channel("w")
        ch.subscribers.add(lambda e: asyncio.sleep(0))            # keep the channel alive

        async def job(c):
            await c.publish({"type": "NODE_UPDATE", "node": "coder", "status": "pending"})

        mgr.start("w", job, fresh=True)
        await ch.task
        ch.state["plan_steps"] = 3
        mgr.start("w", job, fresh=False)
        await ch.task
        assert len(ch.events) == 2 and ch.state["plan_steps"] == 3
        mgr.start("w", job, fresh=True)
        await ch.task
        assert len(ch.events) == 1 and ch.state["plan_steps"] == 0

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
