"""WebSocket protocol of /ws/{workspace_id}, driven end to end with a scripted LLM."""
import json
import uuid

import pytest
from fastapi.testclient import TestClient

try:
    from langgraph.checkpoint.memory import InMemorySaver as MemorySaver
except ImportError:
    from langgraph.checkpoint.memory import MemorySaver

import main
from core.graph import compile_graph

FENCE = "```"


def responder(queue):
    def respond(system, user):
        if "Orchestrator" in system:
            return json.dumps({"execution_queue": queue, "agent_tasks": {}, "reasoning": "plan"})
        if "Coder specialist" in system:
            return f"### app.py\n{FENCE}python\nprint('ws')\n{FENCE}"
        return "Notes."
    return respond


@pytest.fixture
def ws_app(monkeypatch, fake_llm):
    def setup(queue, hitl=False):
        fake_llm(responder(queue))
        graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=None if hitl else [])
        monkeypatch.setattr(main.app.state, "agentsphere_graph", graph, raising=False)
        return TestClient(main.app), f"ws_{uuid.uuid4().hex[:8]}"
    return setup


def read_until(ws, predicate, limit=50):
    messages = []
    for _ in range(limit):
        msg = ws.receive_json()
        messages.append(msg)
        if predicate(msg):
            return messages
    raise AssertionError(f"condition not met; got {messages}")


def is_done(msg):
    return msg.get("node") == "merger" and msg.get("status") == "completed"


def test_connect_sends_rehydrate_first(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        first = ws.receive_json()
    assert first["type"] == "REHYDRATE_STATE"
    assert first["timeline"] == []


def test_full_run_streams_node_updates(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build an app"})
        msgs = read_until(ws, is_done)

    seq = [(m["node"], m["status"]) for m in msgs]
    assert seq[0] == ("orchestrator", "running")
    assert ("orchestrator", "completed") in seq
    plan_msg = next(m for m in msgs if m["node"] == "orchestrator" and m["status"] == "completed")
    assert plan_msg["execution_plan"] == [["web_researcher", "coder"], "qa_reviewer"]
    running = {m["node"]: m["depth"] for m in msgs if m["status"] == "running" and m["node"] != "orchestrator"}
    assert running["web_researcher"] == running["coder"] == 1
    assert running["qa_reviewer"] == 2
    final = msgs[-1]
    assert "### app.py" in final["artifact"]
    assert final["tokens"] > 0
    assert sorted(final["specialist_name"]) == ["coder", "qa_reviewer", "web_researcher"]


def test_hitl_pause_then_approve(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        msgs = read_until(ws, lambda m: m.get("status") == "pending")
        assert msgs[-1]["node"] == "coder"
        assert msgs[-1]["owner"] == "Reviewer"

        ws.send_json({"action": "approve"})
        msgs = read_until(ws, is_done)
    assert ("coder", "running") in [(m["node"], m["status"]) for m in msgs]
    assert "### app.py" in msgs[-1]["artifact"]


def test_hitl_deny_skips_agent(ws_app):
    client, wid = ws_app(["strategist", "coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        read_until(ws, lambda m: m.get("status") == "pending")
        ws.send_json({"action": "deny"})
        msgs = read_until(ws, is_done)
    denied = next(m for m in msgs if m["node"] == "coder")
    assert denied["status"] == "error" and "Denied" in denied["log"]
    assert "### app.py" not in msgs[-1]["artifact"]


def test_new_prompt_while_paused_repeats_the_approval_request(ws_app):
    client, wid = ws_app(["coder"], hitl=True)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        read_until(ws, lambda m: m.get("status") == "pending")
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


def test_malformed_and_empty_messages_do_not_kill_the_socket(ws_app):
    client, wid = ws_app(["strategist"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_text("not json")
        ws.send_text("[1, 2, 3]")
        ws.send_json({"prompt": ""})
        ws.send_json({"prompt": "Plan it"})
        msgs = read_until(ws, is_done)
    assert msgs[0]["node"] == "orchestrator" and msgs[0]["status"] == "running"


def test_reconnect_rehydrates_completed_run(ws_app):
    client, wid = ws_app([["web_researcher", "coder"], "qa_reviewer"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        read_until(ws, is_done)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        state = ws.receive_json()
    depth = {n["id"]: n["depth"] for n in state["timeline"]}
    assert depth == {"orchestrator": 0, "web_researcher": 1, "coder": 1, "qa_reviewer": 2, "merger": 3}
    assert "### app.py" in state["values"]["final_artifact"]
    http_state = client.get(f"/workspace/{wid}/state").json()
    assert http_state["timeline"] == state["timeline"]


def test_llm_failure_is_reported_on_the_failing_node(ws_app, monkeypatch):
    client, wid = ws_app(["strategist"])
    import core.common as common

    def boom(model_id, kwargs):
        raise RuntimeError("groq unavailable")

    monkeypatch.setattr(common, "_call", boom)
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Plan"})
        msgs = read_until(ws, lambda m: m.get("status") == "error")
    assert msgs[-1]["node"] == "orchestrator"
    assert "groq unavailable" in msgs[-1]["log"]


def test_modifier_mode_reruns_one_agent_and_keeps_other_files(ws_app):
    client, wid = ws_app(["coder", "communications"])
    with client.websocket_connect(f"/ws/{wid}") as ws:
        ws.receive_json()
        ws.send_json({"prompt": "Build"})
        first = read_until(ws, is_done)[-1]["artifact"]
        ws.send_json({"prompt": "Tweak the copy", "mode": "modifier", "rerun_target": "communications"})
        msgs = read_until(ws, is_done)
    assert "Modifier mode" in msgs[0]["log"]
    assert "### app.py" in first and "### app.py" in msgs[-1]["artifact"]
    assert [m["node"] for m in msgs if m["status"] == "running" and m["node"] not in ("orchestrator", "merger")] == ["communications"]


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
