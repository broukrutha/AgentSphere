"""WebSocket protocol tests: real FastAPI app, in-memory checkpointer,
scripted LLM. No network, no database."""

import asyncio
import itertools

import pytest
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import InMemorySaver
from starlette.websockets import WebSocketDisconnect

from core.graph import compile_graph
from core.runs import hub
from main import create_app
from tests.fakes import FakePool, completion

_ids = itertools.count()


def _ws_id() -> str:
    return f"ws_t{next(_ids)}"


def _client(hitl_nodes=()):
    app = create_app(use_lifespan=False)
    app.state.agentsphere_pool = FakePool()
    app.state.agentsphere_graph = compile_graph(InMemorySaver(), hitl_nodes=list(hitl_nodes))
    return TestClient(app)


def _until(ws, msg_type="RUN_FINISHED", limit=200):
    seen = []
    for _ in range(limit):
        msg = ws.receive_json()
        seen.append(msg)
        if msg.get("type") == msg_type:
            return seen
    raise AssertionError(f"no {msg_type} in {seen}")


def test_disallowed_origin_is_refused_before_accept():
    with pytest.raises(WebSocketDisconnect) as err:
        with _client().websocket_connect(f"/ws/{_ws_id()}", headers={"Origin": "https://evil.example"}):
            pass
    assert err.value.code == 1008


def test_missing_key_closes_with_4401(monkeypatch):
    monkeypatch.setenv("AGENTSPHERE_API_KEY", "k3y")
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        with pytest.raises(WebSocketDisconnect) as err:
            ws.receive_json()
    assert err.value.code == 4401


def test_key_in_subprotocol_is_accepted(monkeypatch, fake_llm):
    monkeypatch.setenv("AGENTSPHERE_API_KEY", "k3y")
    with _client().websocket_connect(f"/ws/{_ws_id()}", subprotocols=["agentsphere", "bearer.k3y"]) as ws:
        assert ws.accepted_subprotocol == "agentsphere"
        assert ws.receive_json()["type"] == "REHYDRATE_STATE"


def test_invalid_workspace_id_is_closed():
    with _client().websocket_connect("/ws/bad.id") as ws:
        with pytest.raises(WebSocketDisconnect) as err:
            ws.receive_json()
    assert err.value.code == 1008


def test_full_run_streams_updates_and_finishes(fake_llm):
    fake_llm.plan = {"execution_queue": [["coder", "strategist"]], "agent_tasks": {}, "reasoning": "r"}
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        assert ws.receive_json()["type"] == "REHYDRATE_STATE"
        ws.send_json({"type": "run", "prompt": "build a landing page"})
        messages = _until(ws)

    finished = messages[-1]
    assert finished == {"type": "RUN_FINISHED", "status": "completed", "error": None}
    merger = next(m for m in messages if m.get("node") == "merger" and m.get("status") == "completed")
    assert "### coder/main.py" in merger["artifact"]
    assert merger["tokens"] == 90  # whole-run total, not the merger's own 0
    nodes_done = {
        m["node"] for m in messages if m.get("type") == "NODE_UPDATE" and m["status"] == "completed"
    }
    assert {"orchestrator", "coder", "strategist", "merger"} <= nodes_done


def test_invalid_run_request_is_rejected(fake_llm):
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        ws.receive_json()
        ws.send_json({"type": "run", "prompt": "   "})
        messages = _until(ws)
        assert messages[-1]["status"] == "rejected"
        ws.send_json({"type": "run", "prompt": "x", "rerun_target": "rm -rf"})
        assert _until(ws)[-1]["status"] == "rejected"
    assert fake_llm.calls == []


def test_malformed_messages_get_a_notice():
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        ws.receive_json()
        ws.send_text("{not json")
        notice = ws.receive_json()
        assert notice["type"] == "NOTICE" and notice["level"] == "error"
        ws.send_text("[1, 2]")
        assert ws.receive_json()["type"] == "NOTICE"


def test_approval_round_trip_over_the_socket(fake_llm):
    fake_llm.plan = {"execution_queue": [["coder", "strategist"]], "agent_tasks": {}, "reasoning": "r"}
    workspace = _ws_id()
    client = _client(hitl_nodes=["coder"])
    with client.websocket_connect(f"/ws/{workspace}") as ws:
        ws.receive_json()
        ws.send_json({"type": "run", "prompt": "go"})
        messages = _until(ws)
        assert messages[-1]["status"] == "awaiting_approval"
        request = next(m for m in messages if m["type"] == "APPROVAL_REQUIRED")
        (approval,) = request["approvals"]
        assert approval["node"] == "coder" and approval["kind"] == "node"

        # A new prompt cannot silently discard the paused run.
        ws.send_json({"type": "run", "prompt": "something else"})
        assert _until(ws)[-1]["status"] == "awaiting_approval"

    # Reconnecting (e.g. after a refresh) shows the pending approval.
    with client.websocket_connect(f"/ws/{workspace}") as ws:
        state = ws.receive_json()
        assert state["pending_approvals"][0]["interrupt_id"] == approval["interrupt_id"]
        ws.send_json({"action": "approve", "interrupt_id": approval["interrupt_id"]})
        messages = _until(ws)
        assert messages[-1]["status"] == "completed"
        merger = next(m for m in messages if m.get("node") == "merger" and m.get("status") == "completed")
        assert "### coder/main.py" in merger["artifact"]
        # The sibling replayed from the checkpoint is not reported twice.
        assert not [m for m in messages if m.get("node") == "strategist" and m.get("status") == "completed"]

        ws.send_json({"action": "approve"})
        assert "Nothing is currently awaiting approval" in ws.receive_json()["message"]


def test_cancel_stops_a_running_workflow(fake_llm):
    async def slow(request, n):
        await asyncio.sleep(30)
        return completion("never")

    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = slow
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        ws.receive_json()
        ws.send_json({"type": "run", "prompt": "go"})
        # Wait until the coder is running, then cancel.
        while True:
            msg = ws.receive_json()
            if msg.get("node") == "coder" and msg.get("status") == "running":
                break
        ws.send_json({"action": "cancel"})
        messages = _until(ws)
        assert messages[-1]["status"] == "cancelled"
        ws.send_json({"action": "cancel"})
        assert ws.receive_json()["message"] == "No run is in progress."


def test_failed_runs_report_a_generic_error(fake_llm):
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = lambda request, n: RuntimeError("secret internal detail")
    with _client().websocket_connect(f"/ws/{_ws_id()}") as ws:
        ws.receive_json()
        ws.send_json({"type": "run", "prompt": "go"})
        messages = _until(ws)
    finished = messages[-1]
    assert finished["status"] == "failed"
    assert "secret internal detail" not in str(messages)
    error_update = next(m for m in messages if m.get("status") == "error")
    assert error_update["node"] == "coder"


def test_hub_releases_idle_channels(fake_llm):
    workspace = _ws_id()
    with _client().websocket_connect(f"/ws/{workspace}") as ws:
        ws.receive_json()
        assert workspace in hub._channels
    assert workspace not in hub._channels
