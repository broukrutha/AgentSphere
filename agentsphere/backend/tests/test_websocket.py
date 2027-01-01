"""WebSocket protocol of /ws/{workspace_id}, driven end to end with scripted
Groq/Gemini providers.

Messages a client receives:
  REHYDRATE_STATE  first, on connect
  NODE_UPDATE      a node started, finished, failed, paused or was stopped
  NODE_STREAM      live text from a node (delta) or "clear what you have" (reset)
  NODE_ACTIVITY    progress notes: model chosen, searches, sources found, tools
  RUN_STATUS       running / paused / completed / cancelled / error, or an
                   answer to this socket only: idle / busy
"""
import asyncio
import json
import threading
import time
import uuid
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

try:
    from langgraph.checkpoint.memory import InMemorySaver as MemorySaver
except ImportError:
    from langgraph.checkpoint.memory import MemorySaver

import main
from conftest import grounded
from core.graph import compile_graph
from core.llm import LLMError, Source

FENCE = "```"
CODE = f"### app.py\n{FENCE}python\nprint('ws')\n{FENCE}"


def responder(queue):
    def respond(system, user):
        if "Orchestrator" in system:
            return json.dumps({"execution_queue": queue, "agent_tasks": {}, "reasoning": "plan"})
        if "Coder specialist" in system:
            return CODE
        return "Notes."
    return respond


@asynccontextmanager
async def _no_lifespan(app):
    yield


@pytest.fixture
def ws_app(monkeypatch, fake_llm):
    """A client whose sockets share one event loop, like a real server, with
    no database: the graph runs on an in-memory checkpointer."""
    clients = []

    def setup(queue, hitl=False):
        fake_llm(responder(queue))
        graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=None if hitl else [])
        monkeypatch.setattr(main.app.state, "agentsphere_graph", graph, raising=False)
        monkeypatch.setattr(main.app.router, "lifespan_context", _no_lifespan)
        client = TestClient(main.app)
        client.__enter__()
        clients.append(client)
        return client, f"ws_{uuid.uuid4().hex[:8]}"

    yield setup
    for client in clients:
        client.__exit__(None, None, None)


def read_until(ws, predicate, limit=800):
    messages = []
    for _ in range(limit):
        msg = ws.receive_json()
        messages.append(msg)
        if predicate(msg):
            return messages
    raise AssertionError(f"condition not met; got {messages[-20:]}")


def run_status(*statuses):
    return lambda m: m.get("type") == "RUN_STATUS" and m.get("status") in statuses


run_finished = run_status("completed", "paused", "cancelled", "error")


def updates(msgs):
    return [m for m in msgs if m.get("type") == "NODE_UPDATE"]


def merger(msgs):
    return next(m for m in reversed(msgs) if m.get("node") == "merger" and m.get("status") == "completed")


def is_update(node, status):
    return lambda m: m.get("type") == "NODE_UPDATE" and m.get("node") == node and m.get("status") == status


def run_prompt(ws, prompt="Build", **extra):
    ws.send_json({"prompt": prompt, **extra})
    return read_until(ws, run_finished)


# --- connecting -------------------------------------------------------------------

def test_connect_sends_rehydrate_first(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        first = ws.receive_json()
    assert first["type"] == "REHYDRATE_STATE"
    assert first["timeline"] == []


@pytest.mark.parametrize("cancelled", [False, True], ids=["closed-tab", "cancelled-load"])
def test_leaving_during_initial_sync_releases_subscription(monkeypatch, cancelled):
    wid = f"ws_{uuid.uuid4().hex}"
    socket = SimpleNamespace(
        headers={}, app=main.app, accept=AsyncMock(),
        send_json=AsyncMock(side_effect=main.WebSocketDisconnect()),
        receive_json=AsyncMock(side_effect=main.WebSocketDisconnect()),
    )
    monkeypatch.setattr(main.app.state, "agentsphere_graph", object(), raising=False)
    load = AsyncMock(return_value={}, side_effect=asyncio.CancelledError if cancelled else None)
    monkeypatch.setattr(main, "_workspace_state", load)
    if cancelled:
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(main.workspace_socket(socket, wid))
    else:
        asyncio.run(main.workspace_socket(socket, wid))
        socket.send_json.assert_awaited_once()
    socket.receive_json.assert_not_awaited()
    assert main.runs.get(wid) is None


@pytest.mark.parametrize("origin", ["http://localhost:3000", "http://127.0.0.1:3000/", None])
def test_frontend_and_non_browser_origins_may_connect(ws_app, origin):
    client, wid = ws_app(["strategist"])
    headers = {"origin": origin} if origin else {}
    with client.websocket_connect(f"/ws/{wid}", headers=headers) as ws:
        assert ws.receive_json()["type"] == "REHYDRATE_STATE"


def test_other_websites_cannot_open_the_socket(ws_app):
    from starlette.websockets import WebSocketDisconnect

    client, wid = ws_app(["strategist"])
    with pytest.raises(WebSocketDisconnect) as rejected:
        with client.websocket_connect(f"/ws/{wid}", headers={"origin": "https://evil.example"}):
            pass
    assert rejected.value.code == 1008


# --- a full run ---------------------------------------------------------------------

def test_full_run_streams_node_updates(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Build an app")

    seq = [(m["node"], m["status"]) for m in updates(msgs)]
    assert seq[0] == ("orchestrator", "running")
    assert ("orchestrator", "completed") in seq
    plan_msg = next(m for m in updates(msgs) if m["node"] == "orchestrator" and m["status"] == "completed")
    assert plan_msg["execution_plan"] == [["web_researcher", "coder"], "qa_reviewer"]
    assert plan_msg["model"] == "groq:llama-3.3-70b-versatile"
    running = {m["node"]: m["depth"] for m in updates(msgs) if m["status"] == "running" and m["node"] != "orchestrator"}
    assert running["web_researcher"] == running["coder"] == 1
    assert running["qa_reviewer"] == 2
    final = merger(msgs)
    assert "### app.py" in final["artifact"]
    assert final["tokens"] > 0
    assert sorted(final["specialist_name"]) == ["coder", "qa_reviewer", "web_researcher"]


def test_every_message_is_timestamped_and_the_run_is_bracketed(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Plan")
    assert all(isinstance(m.get("ts"), int) for m in msgs)
    statuses = [m for m in msgs if m["type"] == "RUN_STATUS"]
    assert [s["status"] for s in statuses] == ["running", "completed"]
    assert statuses[-1]["elapsed_ms"] >= 0 and statuses[-1]["tokens"] > 0


def test_agent_text_streams_live_before_the_node_completes(ws_app):
    client, wid = ws_app(["coder"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
    done_at = next(i for i, m in enumerate(msgs) if m.get("type") == "NODE_UPDATE"
                   and m["node"] == "coder" and m["status"] == "completed")
    stream = [m for m in msgs[:done_at] if m.get("type") == "NODE_STREAM" and m["node"] == "coder"]
    assert stream and stream[0].get("reset") is True           # a fresh start clears the panel
    assert "".join(m.get("delta", "") for m in stream) == CODE
    completed = msgs[done_at]
    assert completed["model"] == "gemini:gemini-flash-latest"
    assert completed["tokens"] > 0 and completed["latency_ms"] >= 0


def test_activity_names_the_model_answering(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Plan")
    acts = [m for m in msgs if m.get("type") == "NODE_ACTIVITY"]
    assert any(a["node"] == "orchestrator" and a["phase"] == "plan" for a in acts)
    assert any(a["node"] == "strategist" and a["phase"] == "model"
               and a["model"] == "groq:llama-3.3-70b-versatile" for a in acts)


def test_fallback_to_the_other_provider_is_visible(ws_app, fake_providers, monkeypatch):
    client, wid = ws_app(["strategist"])
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    gemini_script = fake_providers["gemini"].script
    fake_providers["groq"].script = lambda model_id, req: LLMError("over capacity", kind="unavailable", status=503)
    fake_providers["gemini"].script = gemini_script
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Plan")
    switched = [m for m in msgs if m.get("type") == "NODE_ACTIVITY" and m.get("phase") == "fallback"]
    assert {m["node"] for m in switched} == {"orchestrator", "strategist"}
    assert all(m["model"].startswith("gemini:") for m in switched)
    done = next(m for m in updates(msgs) if m["node"] == "strategist" and m["status"] == "completed")
    assert done["model"] == "gemini:gemini-flash-latest"


def test_research_streams_searches_and_sources(ws_app, fake_providers):
    client, wid = ws_app(["web_researcher"])
    base = fake_providers["gemini"].script

    def gemini(model_id, req):
        system = req.messages[0]["content"]
        if req.web_search:
            query = req.messages[-1]["content"]
            return grounded(
                f"Fact about {query}.",
                [Source(f"Page for {query}", f"https://example.com/{len(query)}", "example.com")],
                supports=[(len(f"Fact about {query}."), [0])],
            )
        if "plan web research" in system:
            return json.dumps({"queries": ["groq speed", "gemini grounding"]})
        if "review research findings" in system:
            return json.dumps({"follow_up": []})
        return base(model_id, req)

    fake_providers["gemini"].script = gemini
    fake_providers["groq"].script = gemini
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Compare Groq and Gemini")

    acts = [m for m in msgs if m.get("type") == "NODE_ACTIVITY" and m["node"] == "web_researcher"]
    searches = [a for a in acts if a.get("phase") == "search"]
    assert {a["query"] for a in searches} == {"groq speed", "gemini grounding"}
    assert {a["status"] for a in searches} == {"running", "done"}
    sources = [a for a in acts if a.get("phase") == "sources"]
    assert len(sources[-1]["sources"]) == 2
    done = next(m for m in updates(msgs) if m["node"] == "web_researcher" and m["status"] == "completed")
    assert len(done["sources"]) == 2
    assert "## Sources" in done["artifact"] and "https://example.com/" in done["artifact"]


# --- approvals -----------------------------------------------------------------------

def test_hitl_pause_then_approve(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
        pending = [m for m in updates(msgs) if m["status"] == "pending"]
        assert pending[-1]["node"] == "coder"
        assert pending[-1]["owner"] == "Reviewer"
        assert msgs[-1]["status"] == "paused"

        ws.send_json({"action": "approve"})
        msgs = read_until(ws, run_status("completed"))
    assert ("coder", "running") in [(m["node"], m["status"]) for m in updates(msgs)]
    assert "### app.py" in merger(msgs)["artifact"]


def test_hitl_deny_skips_agent(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "deny"})
        msgs = read_until(ws, run_status("completed"))
    denied = next(m for m in updates(msgs) if m["node"] == "coder")
    # Not "error": the reviewer chose this, and the run goes on.
    assert denied["status"] == "skipped" and "Denied" in denied["log"]
    assert "### app.py" not in merger(msgs)["artifact"]
    # Reopening the workspace says the same.
    saved = client.get(f"/workspace/{wid}/state").json()["timeline"]
    assert {n["id"]: n["status"] for n in saved}["coder"] == "skipped"


def test_new_prompt_while_paused_repeats_the_approval_request(ws_app):
    client, wid = ws_app(["coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"prompt": "Something else"})
        refusal, again = ws.receive_json(), ws.receive_json()
    assert refusal["status"] == "busy" and "open question" in refusal["message"]
    assert again["type"] == "REHYDRATE_STATE" and again["pending_approval_nodes"] == ["coder"]


def test_approve_with_nothing_pending_reports_error(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"action": "approve"})
        msg = ws.receive_json()
    assert msg["status"] == "idle"
    assert "Nothing is currently awaiting approval" in msg["message"]


# --- robustness ----------------------------------------------------------------------

def test_malformed_and_empty_messages_do_not_kill_the_socket(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_text("not json")
        ws.send_text("[1, 2, 3]")
        ws.send_json({"prompt": ""})
        msgs = run_prompt(ws, "Plan it")
    assert updates(msgs)[0]["node"] == "orchestrator" and updates(msgs)[0]["status"] == "running"
    assert msgs[-1]["status"] == "completed"


def test_reconnect_rehydrates_completed_run(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        state = ws.receive_json()
    depth = {n["id"]: n["depth"] for n in state["timeline"]}
    assert depth == {"orchestrator": 0, "web_researcher": 1, "coder": 1, "qa_reviewer": 2, "merger": 3}
    assert "### app.py" in state["values"]["final_artifact"]
    coder = next(n for n in state["timeline"] if n["id"] == "coder")
    assert coder["model"] == "gemini:gemini-flash-latest"
    orchestrator = next(n for n in state["timeline"] if n["id"] == "orchestrator")
    assert orchestrator["model"] == "groq:llama-3.3-70b-versatile"
    http_state = client.get(f"/workspace/{wid}/state").json()
    assert http_state["timeline"] == state["timeline"]


def test_llm_failure_is_reported_on_the_failing_node(ws_app, fake_providers, monkeypatch):
    client, wid = ws_app(["strategist"])
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    for provider in fake_providers.values():
        provider.script = lambda model_id, req: LLMError("provider unavailable", kind="unavailable", status=503)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Plan")
    failed = [m for m in updates(msgs) if m["status"] == "error"]
    assert failed[-1]["node"] == "orchestrator"
    assert "models are unavailable" in failed[-1]["log"]
    assert msgs[-1] == {**msgs[-1], "type": "RUN_STATUS", "status": "error", "node": "orchestrator"}


def test_modifier_mode_reruns_one_agent_and_keeps_other_files(ws_app):
    client, wid = ws_app(["coder", "communications"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        first = merger(run_prompt(ws))["artifact"]
        msgs = run_prompt(ws, "Tweak the copy", mode="modifier", rerun_target="communications")
    assert "Modifier mode" in updates(msgs)[0]["log"]
    assert "### app.py" in first and "### app.py" in merger(msgs)["artifact"]
    rerun = [m["node"] for m in updates(msgs)
             if m["status"] == "running" and m["node"] not in ("orchestrator", "merger")]
    assert rerun == ["communications"]


# --- stop, second tabs and reconnecting mid-run ------------------------------------------

class GatedProvider:
    """Streams `partial`, then waits for the test to open the gate."""

    def __init__(self, name, inner, gate, partial="Drafting the plan... "):
        self.name, self.inner, self.gate, self.partial = name, inner, gate, partial
        self.waiting = threading.Event()

    async def stream(self, model_id, req, on_delta, heartbeat):
        system = req.messages[0]["content"]
        if "Orchestrator" in system:
            return await self.inner.stream(model_id, req, on_delta, heartbeat)
        await on_delta(self.partial)
        self.waiting.set()
        while not self.gate.is_set():
            heartbeat()
            await asyncio.sleep(0.01)
        return await self.inner.stream(model_id, req, on_delta, heartbeat)

    async def list_models(self):
        return []


@pytest.fixture
def gated(fake_providers):
    from core import llm

    gate = threading.Event()
    provider = GatedProvider("groq", fake_providers["groq"], gate)
    llm.set_provider("groq", provider)
    yield provider
    gate.set()


def wait_for(flag, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not flag.is_set():
        assert time.monotonic() < deadline, "timed out waiting for the run"
        time.sleep(0.01)


def test_stop_cancels_the_run_and_the_next_prompt_starts_clean(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
        ws.send_json({"action": "cancel"})
        msgs = read_until(ws, run_finished)
        assert msgs[-1]["status"] == "cancelled"
        assert is_update("strategist", "cancelled")(next(m for m in updates(msgs) if m["status"] == "cancelled"))

        gated.gate.set()
        again = run_prompt(ws, "Plan again")
    assert again[-1]["status"] == "completed"
    assert "Notes." in merger(again)["artifact"]


def test_stop_with_nothing_running_says_so(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"action": "stop"})
        msg = ws.receive_json()
    assert msg == {"type": "RUN_STATUS", "status": "idle", "message": "Nothing is running."}


def test_prompt_while_running_is_refused(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
        ws.send_json({"prompt": "Another one"})
        refusal = read_until(ws, run_status("busy"))[-1]
        assert "already in progress" in refusal["message"]
        # The tab is shown the run that is in the way, with its prompt.
        shown = read_until(ws, lambda m: m["type"] == "REHYDRATE_STATE")[-1]
        assert shown["events"][0]["prompt"] == "Plan"
        gated.gate.set()
        read_until(ws, run_status("completed"))


def test_only_the_tab_that_starts_a_run_gets_a_receipt(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as first, client.websocket_connect(f"/ws/{wid}") as other:
        first.receive_json()
        other.receive_json()
        first.send_json({"prompt": "My plan", "request_id": "first"})
        wait_for(gated.waiting)
        other.send_json({"prompt": "My plan", "request_id": "second"})
        messages = read_until(other, run_status("busy"))
        assert not any(m["type"] == "PROMPT_ACCEPTED" for m in messages)
        assert other.receive_json()["type"] == "REHYDRATE_STATE"
        gated.gate.set()
        receipts = [m for m in read_until(first, run_finished) if m["type"] == "PROMPT_ACCEPTED"]
        assert [m["request_id"] for m in receipts] == ["first"]


def test_simultaneous_prompts_do_not_silently_drop_a_request(ws_app, gated, monkeypatch):
    client, wid = ws_app(["strategist"])
    graph = main.app.state.agentsphere_graph
    original = graph.aget_state
    reading = threading.Event()
    release = threading.Event()

    async def delayed_read(*args, **kwargs):
        result = await original(*args, **kwargs)
        if not reading.is_set():
            reading.set()
            assert await asyncio.to_thread(release.wait, 5)
        return result

    with client.websocket_connect(f"/ws/{wid}") as first, client.websocket_connect(f"/ws/{wid}") as other:
        first.receive_json()
        other.receive_json()
        monkeypatch.setattr(graph, "aget_state", delayed_read)
        first.send_json({"prompt": "First", "request_id": "one"})
        try:
            wait_for(reading)
            other.send_json({"prompt": "Second", "request_id": "two"})
        finally:
            release.set()
        wait_for(gated.waiting)
        gated.gate.set()
        msgs = read_until(other, lambda m: run_status("busy", "completed")(m))
        assert msgs[-1]["status"] == "busy"
        assert not any(m["type"] == "PROMPT_ACCEPTED" for m in msgs)
        assert merger(read_until(first, run_finished))["artifact"]


def test_run_survives_its_tab_closing(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
    gated.gate.set()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = client.get(f"/workspace/{wid}/state").json()
        if "Notes." in (state.get("values") or {}).get("final_artifact", ""):
            break
        time.sleep(0.05)
    else:
        raise AssertionError("the run did not finish after its tab closed")


def test_approving_the_instant_the_pause_is_announced_is_not_refused(ws_app):
    client, wid = ws_app(["coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        read_until(ws, is_update("coder", "pending"))
        ws.send_json({"action": "approve"})        # before RUN_STATUS "paused" arrives
        msgs = read_until(ws, run_status("completed"))
    assert not any(run_status("busy")(m) for m in msgs)
    assert "### app.py" in merger(msgs)["artifact"]


def test_only_the_gated_agent_asks_for_approval_in_a_parallel_step(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
        pending = {m["node"]: m for m in updates(msgs) if m["status"] == "pending"}
        assert pending["coder"]["gated"] is True and pending["coder"]["owner"] == "Reviewer"
        assert pending["web_researcher"]["gated"] is False and pending["web_researcher"]["owner"] is None
        assert "Waiting for the approval" in pending["web_researcher"]["log"]
    with client.websocket_connect(f"/ws/{wid}") as ws:
        state = ws.receive_json()
        timeline = {n["id"]: n for n in state["timeline"]}
        assert timeline["coder"]["gated"] and not timeline["web_researcher"]["gated"]
        assert state["pending_approval_nodes"] == ["coder"]
        ws.send_json({"action": "approve"})        # one approval releases the whole step
        msgs = read_until(ws, run_status("completed"))
    assert sorted(merger(msgs)["specialist_name"]) == ["coder", "qa_reviewer", "web_researcher"]


# --- decisions in a parallel step, stopping a paused run ----------------------------------

def test_deny_skips_only_the_agents_that_asked(ws_app):
    client, wid = ws_app([["web_researcher", "strategist", "coder"], "qa_reviewer"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "deny"})
        msgs = read_until(ws, run_finished)
    assert msgs[-1]["status"] == "completed"
    said = {}
    for m in updates(msgs):
        said.setdefault(m["node"], []).append(m["status"])
    assert said["coder"] == ["skipped"]
    assert said["strategist"] == said["web_researcher"] == said["qa_reviewer"] == ["running", "completed"]
    saved = client.get(f"/workspace/{wid}/state").json()["timeline"]
    assert {n["id"]: n["status"] for n in saved}["coder"] == "skipped"


def test_denying_an_agent_does_not_deny_its_next_step(ws_app):
    client, wid = ws_app(["coder", "strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "deny"})
        msgs = read_until(ws, run_finished)
        assert msgs[-1]["status"] == "paused"               # the second step asks again
        assert is_update("coder", "pending")(updates(msgs)[-1]) and updates(msgs)[-1]["depth"] == 3
        ws.send_json({"action": "approve"})
        done = read_until(ws, run_finished)
    assert is_update("coder", "completed")(next(m for m in updates(done) if m.get("artifact")))
    saved = client.get(f"/workspace/{wid}/state").json()["timeline"]
    assert [(n["id"], n["status"], n["depth"]) for n in saved if n["kind"] == "specialist"] == [
        ("coder", "skipped", 1), ("strategist", "completed", 2), ("coder__1", "completed", 3)]


def test_stop_takes_back_a_permission_request(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "cancel"})
        msgs = read_until(ws, run_finished)
        assert msgs[-1]["status"] == "cancelled"
        assert [(m["node"], m["status"]) for m in updates(msgs)] == [("coder", "cancelled")]
        saved = client.get(f"/workspace/{wid}/state").json()
        assert saved["status"] == "cancelled" and saved["pending_approval_nodes"] == []
        assert [n["id"] for n in saved["timeline"]] == ["orchestrator", "strategist"]
        again = run_prompt(ws, "Something else")            # not held up by the old question
    assert again[-1]["status"] == "paused"


def test_the_question_says_what_the_agent_is_about_to_do(ws_app, fake_llm):
    client, wid = ws_app(["coder"], hitl=True)
    plan = {"execution_queue": ["coder"], "agent_tasks": {"coder": "Write the signup form"}, "reasoning": "plan"}
    fake_llm(lambda system, user: json.dumps(plan) if "Orchestrator" in system else CODE)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
    planned = next(m for m in updates(msgs) if m["node"] == "orchestrator" and m["status"] == "completed")
    assert planned["agent_tasks"] == {"coder": "Write the signup form"}
    saved = client.get(f"/workspace/{wid}/state").json()
    assert saved["status"] == "paused" and saved["values"]["agent_tasks"] == planned["agent_tasks"]


# --- failures ---------------------------------------------------------------------------

class Outage:
    """Makes the named agents fail until it is over."""

    def __init__(self, fake_providers, monkeypatch, *agents):
        monkeypatch.setenv("LLM_MAX_RETRIES", "0")
        self.on = True
        self.calls = []
        for provider in fake_providers.values():
            provider.script = self._wrap(provider.script, agents)

    def _wrap(self, script, agents):
        def scripted(model_id, req):
            system = req.messages[0]["content"]
            self.calls.append(system)
            if self.on and any(name in system for name in agents):
                return LLMError("provider unavailable", kind="unavailable", status=503)
            return script(model_id, req)
        return scripted


@pytest.mark.parametrize("queue,hitl,failed", [
    (["strategist", "communications"], False, "communications"),
    (["strategist", "coder"], True, "coder"),               # approved, then failed
])
def test_a_failed_run_reopens_as_failed_and_continues_from_that_step(
        ws_app, fake_providers, monkeypatch, queue, hitl, failed):
    client, wid = ws_app(queue, hitl=hitl)
    outage = Outage(fake_providers, monkeypatch, "Coder specialist", "Communications specialist")
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
        if hitl:
            ws.send_json({"action": "approve"})
            msgs = read_until(ws, run_finished)
        assert msgs[-1]["status"] == "error" and msgs[-1]["node"] == failed

    with client.websocket_connect(f"/ws/{wid}") as ws:
        state = ws.receive_json()
        assert state["status"] == "error" and state["failed_node"] == failed
        assert "unavailable" in state["message"]
        assert state["pending_approval_nodes"] == []        # it broke, it is not asking
        assert [(n["id"], n["status"]) for n in state["timeline"]] == [
            ("orchestrator", "completed"), ("strategist", "completed"), (failed, "error")]

        outage.on = False
        outage.calls.clear()
        ws.send_json({"action": "retry"})
        msgs = read_until(ws, run_finished)
    assert msgs[-1]["status"] == "completed"
    assert not any("Orchestrator" in c or "Strategist" in c for c in outage.calls)
    assert merger(msgs)["specialist_name"] == queue
    assert client.get(f"/workspace/{wid}/state").json()["status"] == "completed"


def test_a_failed_parallel_step_blames_the_agent_that_failed(ws_app, fake_providers, monkeypatch):
    """The agents beside it are cancelled, and saved with an error of their own."""
    client, wid = ws_app([["strategist", "communications"]])
    Outage(fake_providers, monkeypatch, "Communications specialist")
    for provider in fake_providers.values():
        answer = provider.script

        async def slowly(model_id, req, answer=answer):
            if "Strategist" in req.messages[0]["content"]:
                await asyncio.sleep(30)
            return answer(model_id, req)
        provider.script = slowly
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        assert run_prompt(ws)[-1]["node"] == "communications"
    state = client.get(f"/workspace/{wid}/state").json()
    assert state["failed_node"] == "communications" and "unavailable" in state["message"]
    assert {n["id"]: n["status"] for n in state["timeline"]} == {
        "orchestrator": "completed", "strategist": "cancelled", "communications": "error"}


def test_a_step_that_needs_permission_is_not_reported_as_working_first(ws_app):
    client, wid = ws_app([["strategist", "coder"]], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
    assert msgs[-1]["status"] == "paused"
    steps = [(m["node"], m["status"]) for m in msgs if m["type"] == "NODE_UPDATE" and m["node"] != "orchestrator"]
    assert sorted(steps) == [("coder", "pending"), ("strategist", "pending")]


def test_retry_after_a_parallel_step_keeps_the_agent_that_finished(ws_app, fake_providers, monkeypatch):
    client, wid = ws_app([["strategist", "communications"]])
    outage = Outage(fake_providers, monkeypatch, "Communications specialist")
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        assert run_prompt(ws)[-1]["status"] == "error"
        outage.on = False
        ws.send_json({"action": "retry"})
        msgs = read_until(ws, run_finished)
    assert msgs[-1]["status"] == "completed"
    assert sorted(merger(msgs)["specialist_name"]) == ["communications", "strategist"]
    # Each agent reports once per time it was started.
    for node in ("communications", "strategist"):
        said = [m["status"] for m in updates(msgs) if m["node"] == node]
        assert said in ([], ["running", "completed"])


def test_planning_that_fails_can_be_tried_again(ws_app, fake_providers, monkeypatch):
    client, wid = ws_app(["strategist"])
    outage = Outage(fake_providers, monkeypatch, "Orchestrator")
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        assert run_prompt(ws)[-1]["status"] == "error"
        saved = client.get(f"/workspace/{wid}/state").json()
        assert saved["status"] == "error" and saved["failed_node"] == "orchestrator"
        outage.on = False
        ws.send_json({"action": "retry"})
        assert read_until(ws, run_finished)[-1]["status"] == "completed"


def test_retry_with_nothing_failed_says_so(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "retry"})
        msg = ws.receive_json()
    assert msg["status"] == "idle" and "no failed step" in msg["message"]


def test_long_plans_do_not_hit_the_step_limit(ws_app):
    plan = ["strategist", "communications"] * 6
    client, wid = ws_app(plan)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws)
    assert msgs[-1]["status"] == "completed"
    saved = client.get(f"/workspace/{wid}/state").json()["timeline"]
    assert len({n["id"] for n in saved}) == len(plan) + 2
    assert [n["depth"] for n in saved] == list(range(len(plan) + 2))


# --- joining a run in flight ---------------------------------------------------------------

def test_a_tab_that_joins_mid_run_gets_one_message_with_everything_so_far(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as first:
        first.receive_json()
        gated.gate.set()
        run_prompt(first, "The run before")
        gated.gate.clear()
        gated.waiting.clear()
        first.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
        time.sleep(0.15)   # past the stream batching interval
        over_http = client.get(f"/workspace/{wid}/state").json()
        with client.websocket_connect(f"/ws/{wid}") as second:
            state = second.receive_json()
            for seen in (state, over_http):
                assert seen["status"] == "running"
                assert seen["pending_approval_nodes"] == []     # working, not asking
                assert seen["timeline"] == [] and seen["values"] == {}   # nothing of the run before
            events = state["events"]
            assert all(e["replay"] for e in events)
            assert any(is_update("orchestrator", "completed")(e) for e in events)
            assert any(is_update("strategist", "running")(e) for e in events)
            assert events[-1]["delta"] == "Drafting the plan... "
            gated.gate.set()
            rest = read_until(second, run_finished)
    assert not any(m.get("replay") for m in rest)
    assert [m["status"] for m in updates(rest) if m["node"] == "strategist"] == ["completed"]


def test_a_paused_run_picked_up_after_a_restart_can_be_joined(ws_app, gated):
    from core.runs import runs

    client, wid = ws_app(["coder", "strategist"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
    assert runs.get(wid) is None                            # what a restart leaves behind
    with client.websocket_connect(f"/ws/{wid}") as ws:
        assert ws.receive_json()["pending_approval_nodes"] == ["coder"]
        ws.send_json({"action": "approve"})
        wait_for(gated.waiting)
        with client.websocket_connect(f"/ws/{wid}") as second:
            state = second.receive_json()
            assert state["status"] == "running" and state["pending_approval_nodes"] == []
            assert [n["id"] for n in state["timeline"]] == ["orchestrator", "coder"]
            assert is_update("coder", "running")(next(e for e in state["events"] if e.get("node") == "coder"))
            gated.gate.set()
            assert read_until(second, run_finished)[-1]["status"] == "completed"


def test_a_run_that_failed_to_plan_keeps_the_result_before_it(ws_app, fake_providers, monkeypatch):
    client, wid = ws_app(["strategist"])
    outage = Outage(fake_providers, monkeypatch, "Orchestrator")
    outage.on = False
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        outage.on = True
        assert run_prompt(ws, "Another plan")[-1]["status"] == "error"
        saved = client.get(f"/workspace/{wid}/state").json()
        assert saved["status"] == "completed" and "Notes." in saved["values"]["final_artifact"]
        outage.on = False
        ws.send_json({"action": "retry"})                   # still possible from this tab
        assert read_until(ws, run_finished)[-1]["status"] == "completed"


def test_refinement_respects_file_selection_and_keeps_the_rest_in_the_result(ws_app, fake_llm):
    client, wid = ws_app(["coder"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        requests = []

        def respond(system, user):
            requests.append(user)
            return "Change made."

        fake_llm(respond)
        msgs = run_prompt(ws, "Edit", mode="modifier", rerun_target="strategist",
                          file_context="--- chosen.txt ---\nselected", explicit_context=True)
        assert "selected" in requests[-1] and "print('ws')" not in requests[-1]
        assert "print('ws')" in merger(msgs)["artifact"]
        # Clients without a selection still receive the previous artifact.
        run_prompt(ws, "More", mode="modifier", rerun_target="strategist")
        assert "print('ws')" in requests[-1]


def test_approval_is_bound_to_the_current_question_after_reload(ws_app):
    client, wid = ws_app(["coder", "data_analyst"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        first = run_prompt(ws)[-1]["approval_id"]
        ws.send_json({"action": "approve", "approval_id": first})
        second = read_until(ws, run_finished)[-1]["approval_id"]
        assert second and second != first
    with client.websocket_connect(f"/ws/{wid}") as ws:
        assert ws.receive_json()["approval_id"] == second
        ws.send_json({"action": "deny", "approval_id": first})
        assert ws.receive_json()["status"] == "busy"
        assert ws.receive_json()["approval_id"] == second
        ws.send_json({"action": "approve", "approval_id": second})
        assert read_until(ws, run_finished)[-1]["status"] == "completed"


def test_second_approval_does_not_repeat_the_first_write(ws_app, monkeypatch, fake_providers):
    from core import graph, common
    from test_common import FakeMcp, tool_round, answer

    client, wid = ws_app(["strategist"])
    mcp = FakeMcp({"notes__save": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)

    async def config(name):
        return {"tools": ["notes__save"]}

    def respond(model, req):
        if req.messages[-1]["role"] == "tool":
            return answer("Saved both")
        return tool_round(("notes__save", {"page": 1}), ("notes__save", {"page": 2}))

    monkeypatch.setattr(graph, "load_agent_config", config)
    fake_providers["groq"].script = respond
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        first = run_prompt(ws, "Save", mode="modifier", rerun_target="strategist")
        assert first[-1]["status"] == "paused"
        assert mcp.called == []
        ws.send_json({"action": "approve", "approval_id": first[-1]["approval_id"]})
        second = read_until(ws, run_finished)
        assert second[-1]["status"] == "paused"
        assert mcp.called == [("notes__save", {"page": 1})]
        ws.send_json({"action": "approve", "approval_id": second[-1]["approval_id"]})
        assert read_until(ws, run_finished)[-1]["status"] == "completed"
        assert mcp.called == [("notes__save", {"page": 1}), ("notes__save", {"page": 2})]
