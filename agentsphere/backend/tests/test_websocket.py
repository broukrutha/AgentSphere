"""WebSocket protocol of /ws/{workspace_id}, driven end to end with scripted
Groq/Gemini providers.

Messages a client receives:
  REHYDRATE_STATE  first, on connect
  NODE_UPDATE      a node started, finished, failed, paused or was stopped
  NODE_STREAM      live text from a node (delta) or "clear what you have" (reset)
  NODE_ACTIVITY    progress notes: model chosen, searches, sources found, tools
  RUN_STATUS       running / paused / completed / cancelled / error / idle
"""
import asyncio
import json
import threading
import time
import uuid
from contextlib import asynccontextmanager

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
        monkeypatch.setitem(main.app.state._state, "agentsphere_graph", graph)
        monkeypatch.setitem(main.app.state._state, "agentsphere_shutting_down", False)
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
    assert isinstance(first.get("ts"), int)
    assert first["timeline"] == []
    assert first["pending_tool_approvals"] == {}


@pytest.mark.parametrize("origin", ["http://localhost:3000", "HTTP://Localhost:3000/", "http://127.0.0.1:3000/", None])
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


def test_invalid_workspace_id_and_unready_graph_rejected_before_accept(ws_app, monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    client, wid = ws_app(["strategist"])
    with pytest.raises(WebSocketDisconnect) as rejected:
        with client.websocket_connect("/ws/bad.workspace.id"):
            pass
    assert rejected.value.code == 1008

    monkeypatch.setitem(main.app.state._state, "agentsphere_graph", None)
    with pytest.raises(WebSocketDisconnect) as unready:
        with client.websocket_connect(f"/ws/{wid}"):
            pass
    assert unready.value.code == 1013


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
    assert denied["status"] == "error" and "Denied" in denied["log"]
    assert "### app.py" not in merger(msgs)["artifact"]


def test_new_prompt_while_paused_repeats_the_approval_request(ws_app):
    client, wid = ws_app(["coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"prompt": "Something else"})
        again = ws.receive_json()
    assert again["node"] == "coder" and again["status"] == "pending"


def test_approve_with_nothing_pending_reports_error(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"action": "approve"})
        msg = ws.receive_json()
    assert msg["status"] == "error"
    assert "Nothing is currently awaiting approval" in msg["log"]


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
    assert "provider unavailable" in failed[-1]["log"]
    assert msgs[-1]["type"] == "RUN_STATUS"
    assert msgs[-1]["status"] == "error"
    assert msgs[-1]["node"] == "orchestrator"
    assert "provider unavailable" in msgs[-1]["message"]
    assert isinstance(msgs[-1]["elapsed_ms"], int) and msgs[-1]["elapsed_ms"] >= 0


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
    assert isinstance(msg.get("ts"), int)
    assert {k: v for k, v in msg.items() if k != "ts"} == {
        "type": "RUN_STATUS",
        "status": "idle",
        "message": "Nothing is running.",
    }


def test_prompt_while_running_is_refused(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
        ws.send_json({"prompt": "Another one"})
        refusal = read_until(ws, lambda m: "already in progress" in (m.get("log") or ""))[-1]
        assert refusal["status"] == "running"
        gated.gate.set()
        read_until(ws, run_status("completed"))


def wait_until(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "timed out waiting for condition"
        time.sleep(0.01)


def test_second_tab_is_replayed_the_run_so_far_and_sees_it_finish(ws_app, gated):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as first:
        first.receive_json()
        first.send_json({"prompt": "Plan"})
        wait_for(gated.waiting)
        wait_until(lambda: bool((ch := main.runs.get(wid)) and ch.live_text.get("strategist")))
        with client.websocket_connect(f"/ws/{wid}") as second:
            assert second.receive_json()["type"] == "REHYDRATE_STATE"
            replayed = read_until(second, lambda m: m.get("type") == "NODE_STREAM" and m.get("replay"))
            assert all(m.get("replay") for m in replayed)
            assert any(is_update("orchestrator", "completed")(m) for m in replayed)
            assert any(is_update("strategist", "running")(m) for m in replayed)
            assert replayed[-1]["node"] == "strategist"
            assert replayed[-1]["delta"] == "Drafting the plan... "

            gated.gate.set()
            done_second = read_until(second, run_status("completed"))
        done_first = read_until(first, run_status("completed"))
    assert "Notes." in merger(done_second)["artifact"]
    assert "Notes." in merger(done_first)["artifact"]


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
    assert not any("already in progress" in (m.get("log") or "") for m in msgs)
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


# --- Track C regressions & concurrency ---------------------------------------------

def test_hitl_parallel_deny_preserves_ungated_sibling(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)
        ws.send_json({"action": "deny"})
        msgs = read_until(ws, run_status("completed"))
    denied = next(m for m in updates(msgs) if m["node"] == "coder" and m["status"] == "error")
    assert "Denied" in denied["log"]
    final = merger(msgs)
    assert "coder" in final["specialist_name"]
    assert "web_researcher" in final["specialist_name"]
    assert "qa_reviewer" in final["specialist_name"]
    assert "### app.py" not in final["artifact"]


def test_cancel_while_paused_closes_run_and_allows_new_prompt(ws_app):
    client, wid = ws_app(["coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        run_prompt(ws)  # pauses before coder
        ws.send_json({"action": "cancel"})
        cancelled = read_until(ws, run_status("cancelled"))
        assert any(is_update("coder", "cancelled")(m) for m in cancelled)
        assert cancelled[-1]["status"] == "cancelled"

        # State is no longer pending approval; a new prompt can start cleanly.
        state = client.get(f"/workspace/{wid}/state").json()
        assert state["pending_approval_nodes"] == []

        msgs = run_prompt(ws, "Fresh run")
        assert msgs[-1]["status"] == "paused"
        assert any(is_update("orchestrator", "running")(m) for m in msgs)


def test_crashed_node_does_not_rehydrate_as_pending_approval(ws_app, monkeypatch):
    from types import SimpleNamespace

    client, wid = ws_app(["coder"], hitl=True)
    crashed_snapshot = SimpleNamespace(
        values={
            "execution_plan": ["coder"],
            "execution_queue": [],
            "orchestrator_reasoning": "plan",
            "orchestrator_model": "groq:llama-3.3-70b-versatile",
            "specialist_name": [],
            "specialist_output": [],
            "agent_meta": [],
            "final_artifact": "",
            "total_tokens": 5,
            "total_latency": 10,
        },
        next=("coder",),
        tasks=(SimpleNamespace(name="coder", error="RuntimeError: boom", interrupts=()),),
    )

    class _CrashedGraph:
        interrupt_before_nodes = ["coder", "data_analyst"]

        async def aget_state(self, config):
            return crashed_snapshot

    monkeypatch.setitem(main.app.state._state, "agentsphere_graph", _CrashedGraph())
    state = client.get(f"/workspace/{wid}/state").json()
    assert state["pending_approval_nodes"] == []
    coder = next(n for n in state["timeline"] if n["id"] == "coder")
    assert coder["status"] == "error"
    assert "boom" in coder["error"]

    with client.websocket_connect(f"/ws/{wid}") as ws:
        rehydrate = ws.receive_json()
        assert rehydrate["pending_approval_nodes"] == []
        ws.send_json({"action": "approve"})
        msg = ws.receive_json()
        assert msg["status"] == "error"
        assert "Nothing is currently awaiting approval" in msg["log"]


def test_concurrent_duplicate_deny_only_skips_once(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws1:
        ws1.receive_json()
        run_prompt(ws1)
        with client.websocket_connect(f"/ws/{wid}") as ws2:
            ws2.receive_json()
            ws1.send_json({"action": "deny"})
            ws2.send_json({"action": "deny"})
            msgs = read_until(ws1, run_status("completed"))
            # ws2 receives either the completed run or a benign refusal.
            ws2_msgs = read_until(ws2, lambda m: (
                (m.get("type") == "RUN_STATUS" and m.get("status") == "completed")
                or "already in progress" in (m.get("log") or "")
                or "Nothing is currently awaiting approval" in (m.get("log") or "")
            ))
            assert ws2_msgs
    final = merger(msgs)
    assert final["specialist_name"].count("coder") == 1


def test_replay_during_stream_race_drops_no_events(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as first:
        first.receive_json()
        total = 40
        started = threading.Event()
        portal = client.portal
        go = portal.call(asyncio.Event)

        async def runner(c):
            for i in range(10):
                await c.publish({"type": "NODE_ACTIVITY", "node": "strategist", "idx": i})
            started.set()
            await go.wait()
            for i in range(10, total):
                await c.publish({"type": "NODE_ACTIVITY", "node": "strategist", "idx": i})
                await asyncio.sleep(0.001)
            await c.publish({"type": "RUN_STATUS", "status": "completed"})

        portal.call(lambda: main.runs.start(wid, runner, fresh=True))
        wait_for(started)
        with client.websocket_connect(f"/ws/{wid}") as second:
            assert second.receive_json()["type"] == "REHYDRATE_STATE"
            portal.call(go.set)
            seen = read_until(second, run_status("completed"))
        read_until(first, run_status("completed"))
    idxs = [m["idx"] for m in seen if m.get("type") == "NODE_ACTIVITY" and "idx" in m]
    seqs = [m["seq"] for m in seen if m.get("type") == "NODE_ACTIVITY" and "seq" in m]
    assert idxs == list(range(total))
    assert seqs == list(range(1, total + 1))


def test_tool_approval_rehydrate_exposes_details_and_passes_fingerprint(ws_app, monkeypatch):
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt
    from typing import TypedDict

    class ToolState(TypedDict):
        workspace_id: str
        execution_plan: list
        execution_queue: list
        orchestrator_reasoning: str
        orchestrator_model: str
        specialist_name: list
        specialist_output: list
        agent_meta: list
        final_artifact: str
        total_tokens: int
        total_latency: int

    received_decision = {}

    def tool_node(state):
        decision = interrupt({
            "type": "tool_approval",
            "tool": "srv__write",
            "arguments": {"path": "x.py"},
            "fingerprint": "fp-123",
        })
        received_decision.update(decision if isinstance(decision, dict) else {})
        return {
            "specialist_name": ["coder"],
            "specialist_output": ["done"],
            "final_artifact": "done",
        }

    wf = StateGraph(ToolState)
    wf.add_node("coder", tool_node)
    wf.add_edge(START, "coder")
    wf.add_edge("coder", END)
    graph = wf.compile(checkpointer=MemorySaver(), interrupt_before=[])

    client, wid = ws_app(["coder"])
    monkeypatch.setitem(main.app.state._state, "agentsphere_graph", graph)

    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        msgs = run_prompt(ws, "Do tool")
        assert msgs[-1]["status"] == "paused"

    # Reconnect and inspect REHYDRATE_STATE
    with client.websocket_connect(f"/ws/{wid}") as ws:
        state = ws.receive_json()
        assert state["pending_approval_nodes"] == ["coder"]
        assert state["pending_tool_approvals"]["coder"]["tool"] == "srv__write"
        assert state["pending_tool_approvals"]["coder"]["arguments"] == {"path": "x.py"}
        assert state["pending_tool_approvals"]["coder"]["fingerprint"] == "fp-123"
        coder_entry = next(n for n in state["timeline"] if n["id"] == "coder")
        assert coder_entry["tool"]["fingerprint"] == "fp-123"

        ws.send_json({"action": "approve"})
        read_until(ws, run_status("completed"))

    assert received_decision == {"approved": True, "fingerprint": "fp-123"}


def test_ws_input_validation_and_modifier_preserves_file_context(ws_app, fake_providers):
    client, wid = ws_app(["coder"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()

        # Unknown action
        ws.send_json({"action": "explode"})
        err = ws.receive_json()
        assert err["type"] == "RUN_STATUS" and err["status"] == "error"

        # Invalid mode
        ws.send_json({"prompt": "hi", "mode": "bogus"})
        err = ws.receive_json()
        assert err["status"] == "error" and "mode" in err["message"]

        # Non-string file_context
        ws.send_json({"prompt": "hi", "file_context": 123})
        err = ws.receive_json()
        assert err["status"] == "error" and "file_context" in err["message"]

        # Oversized prompt
        ws.send_json({"prompt": "a" * (main.MAX_WS_PROMPT_CHARS + 1)})
        err = ws.receive_json()
        assert err["status"] == "error" and "limit" in err["message"]

        # Initial run with file_context
        run_prompt(ws, "Create app", file_context="PRESERVE_ME_SENTINEL")

        # Modifier mode omitting file_context keeps the stored file_context
        captured_users = []
        base = fake_providers["gemini"].script

        def spy(model_id, req):
            captured_users.append("\n".join(m["content"] for m in req.messages))
            return base(model_id, req)

        fake_providers["gemini"].script = spy
        run_prompt(ws, "Edit app", mode="modifier", rerun_target="coder")

    assert any("PRESERVE_ME_SENTINEL" in text for text in captured_users)


def test_run_graph_skips_cached_updates_and_respects_shutdown_flag(ws_app, monkeypatch):
    client, wid = ws_app(["strategist"])
    published = []

    class _FakeChannel:
        workspace_id = wid
        running_nodes = {"strategist"}
        started_at = 1
        state = {
            "collected_names": [],
            "collected_outputs": [],
            "current_depth": 1,
            "current_node": "orchestrator",
            "run_start": time.perf_counter(),
        }

        async def publish(self, event):
            published.append(event)

    class _CachedGraph:
        interrupt_before_nodes = []

        async def astream(self, value, config, stream_mode):
            yield ("updates", {"coder": {"specialist_output": ["dup"], "specialist_name": ["coder"]}, "__metadata__": {"cached": True}})
            yield ("updates", {"__interrupt__": ()})
            yield ("updates", {"strategist": {"specialist_output": ["real"], "specialist_name": ["strategist"], "agent_meta": [{}]}})

        async def aget_state(self, config):
            from types import SimpleNamespace
            return SimpleNamespace(values={"total_tokens": 1}, next=(), tasks=())

    monkeypatch.setitem(main.app.state._state, "agentsphere_shutting_down", False)
    ch = _FakeChannel()
    client.portal.call(lambda: main._run_graph(ch, _CachedGraph(), {"configurable": {"thread_id": wid}}, None, resume=True))
    assert ch.state["collected_names"] == ["strategist"]
    assert not any(m.get("node") == "coder" for m in published)

    # During shutdown, CancelledError must NOT write "Run stopped by user."
    updates_called = []

    class _CancellingGraph:
        interrupt_before_nodes = []

        async def astream(self, value, config, stream_mode):
            raise asyncio.CancelledError()
            yield  # pragma: no cover

        async def aget_state(self, config):
            from types import SimpleNamespace
            return SimpleNamespace(values={"x": 1}, next=("strategist",), tasks=())

        async def aupdate_state(self, config, values, as_node=None):
            updates_called.append((values, as_node))

    published.clear()
    monkeypatch.setitem(main.app.state._state, "agentsphere_shutting_down", True)
    client.portal.call(lambda: main._run_graph(_FakeChannel(), _CancellingGraph(), {"configurable": {"thread_id": wid}}, None, resume=False))
    assert updates_called == []
    assert not any(m.get("status") == "cancelled" for m in published)
