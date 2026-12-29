"""End-to-end tests against a real Postgres: app startup, the checkpointer,
the registry, telemetry, workspaces, MCP server CRUD and memory_archivist.

Skipped unless TEST_DATABASE_URL points at a throwaway database, e.g.
    TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test pytest
Models are scripted fakes; nothing is sent to Groq or Gemini.
"""
import asyncio
import json
import os
import sys
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

TEST_DATABASE_URL = os.getenv("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not TEST_DATABASE_URL, reason="TEST_DATABASE_URL is not set")

FENCE = "```"
ECHO_SERVER = str(Path(__file__).parent / "fixtures" / "echo_mcp_server.py")


def responder(queue):
    def respond(system, user):
        if "Orchestrator" in system:
            return json.dumps({"execution_queue": queue, "agent_tasks": {}, "reasoning": "plan"})
        if "Coder specialist" in system:
            return f"### app.py\n{FENCE}python\nprint('pg')\n{FENCE}"
        return "Notes."
    return respond


@pytest.fixture(scope="module")
def client():
    import main
    import core.registry as registry
    import core.telemetry as telemetry
    import core.agents.memory_archivist as archivist

    previous = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = TEST_DATABASE_URL
    archivist._schema_ready = False
    try:
        with TestClient(main.app) as test_client:
            yield test_client
    finally:
        # Leave no closed pool behind for the database-free test modules.
        for attr in ("agentsphere_pool", "agentsphere_graph", "agentsphere_checkpointer"):
            if hasattr(main.app.state, attr):
                delattr(main.app.state, attr)
        registry._pool = None
        telemetry._pool = None
        if previous is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous


def new_id():
    return f"ws_test_{uuid.uuid4().hex[:10]}"


def run_prompt(client, workspace_id, prompt="Build it"):
    """Send one prompt and return every message up to the merger's completion."""
    messages = []
    with client.websocket_connect(f"/ws/{workspace_id}") as ws:
        ws.receive_json()  # REHYDRATE_STATE
        ws.send_json({"prompt": prompt})
        for _ in range(2000):
            msg = ws.receive_json()
            messages.append(msg)
            if msg.get("type") == "RUN_STATUS" and msg.get("status") == "paused":
                ws.send_json({"action": "approve"})   # one decision per paused step
            if msg.get("type") == "RUN_STATUS" and msg.get("status") == "completed":
                return messages
    raise AssertionError(f"run did not finish: {messages}")


def test_startup_seeds_registry_with_groq_and_gemini_models(client):
    health = client.get("/health").json()
    assert health["status"] == "ok" and health["database"] is True
    assert health["llm_ready"] is True

    agents = {a["id"]: a for a in client.get("/agents").json()["agents"]}
    assert len(agents) == 9
    assert agents["coder"]["model"] == "gemini:gemini-flash-latest"
    assert agents["web_researcher"]["model"] == "gemini:gemini-flash-latest"
    assert agents["strategist"]["model"] == "groq:llama-3.3-70b-versatile"
    assert all(a["model"].split(":", 1)[0] in {"groq", "gemini"} for a in agents.values())
    assert not any("openai/" in a["model"] for a in agents.values())


def test_startup_migration_moves_retired_models_and_keeps_groq_and_gemini(client):
    import psycopg

    import main

    async def migrate():
        async with await psycopg.AsyncConnection.connect(TEST_DATABASE_URL, autocommit=True) as conn:
            async with conn.cursor() as cur:
                rows = {"strategist": "groq:openai/gpt-oss-120b", "coder": "ollama:qwen2.5-coder",
                        "communications": "gemini:gemini-2.5-pro", "qa_reviewer": "groq:qwen/qwen3-32b"}
                for agent_id, model in rows.items():
                    await cur.execute("UPDATE agent_registry SET model = %s WHERE id = %s", (model, agent_id))
                await main._seed_registry(cur)
                await cur.execute("SELECT id, model FROM agent_registry WHERE id = ANY(%s)", (list(rows),))
                after = dict(await cur.fetchall())
                for agent_id in rows:         # put the defaults back for the other tests
                    await cur.execute("UPDATE agent_registry SET model = %s WHERE id = %s",
                                      (main.AGENT_DEFAULTS[agent_id]["model"], agent_id))
                return after

    after = asyncio.run(migrate())
    assert after == {
        "strategist": "groq:llama-3.3-70b-versatile",      # OpenAI gpt-oss -> agent default
        "coder": "gemini:gemini-flash-latest",              # retired provider -> agent default
        "communications": "gemini:gemini-2.5-pro",          # user's Gemini choice kept
        "qa_reviewer": "groq:qwen/qwen3-32b",               # user's Groq choice kept
    }


def test_registry_rejects_openai_models(client):
    response = client.put("/agents/coder", json={"system_prompt": "x", "model": "groq:openai/gpt-oss-120b",
                                                 "temperature": 0.2, "tools": []})
    assert response.status_code == 400


def test_registry_edit_reaches_the_llm_call(client, fake_llm):
    original = next(a for a in client.get("/agents").json()["agents"] if a["id"] == "strategist")
    calls = fake_llm(responder(["strategist"]))
    try:
        update = {"system_prompt": "You are STRATEGIST-CUSTOM.", "model": "llama-3.3-70b-versatile",
                  "temperature": 0.3, "tools": []}
        saved = client.put("/agents/strategist", json=update).json()
        assert saved["model"] == "groq:llama-3.3-70b-versatile"

        run_prompt(client, new_id())
        strategist_calls = [(m, s) for m, s in calls if "STRATEGIST-CUSTOM" in s]
        assert strategist_calls and strategist_calls[0][0] == "llama-3.3-70b-versatile"
    finally:
        client.put("/agents/strategist", json={k: original[k] for k in ("system_prompt", "model", "temperature", "tools")})


def test_workspace_lifecycle(client, fake_llm):
    fake_llm(responder([["web_researcher", "coder"], "qa_reviewer"]))
    wid = new_id()

    assert client.put(f"/workspace/{wid}/name", json={"name": "Lifecycle"}).status_code == 200
    assert client.get(f"/workspace/{wid}/name").json()["name"] == "Lifecycle"
    listed = {w["thread_id"]: w for w in client.get("/workspaces").json()["workspaces"]}
    assert listed[wid]["status"] == "new" and listed[wid]["updated_at"]

    # A named workspace can be duplicated before its first run.
    copy = client.post(f"/workspace/{wid}/duplicate").json()["workspace_id"]
    assert client.get(f"/workspace/{copy}/name").json()["name"] == "Lifecycle (copy)"

    final = next(m for m in reversed(run_prompt(client, wid))
                 if m.get("node") == "merger" and m.get("status") == "completed")
    assert "### app.py" in final["artifact"]
    # 12 tokens per fake call: orchestrator, researcher (plan, search, gap
    # check, write), coder and reviewer.
    assert final["tokens"] == 12 * 7

    listed = {w["thread_id"]: w for w in client.get("/workspaces").json()["workspaces"]}
    assert listed[wid]["status"] == "completed" and listed[wid]["tokens"] == 12 * 7
    assert next(iter(listed)) == wid        # the one that ran last comes first

    state = client.get(f"/workspace/{wid}/state").json()
    assert "### app.py" in state["values"]["final_artifact"]
    assert [n["id"] for n in state["timeline"]][0] == "orchestrator"

    logs = client.get("/logs", params={"search": wid, "page_size": 100}).json()
    agents_logged = {item["agent_name"] for item in logs["items"]}
    assert {"orchestrator", "web_researcher", "coder", "qa_reviewer", "merger"} <= agents_logged
    assert all(item["success"] for item in logs["items"])
    assert {item["workspace_name"] for item in logs["items"]} == {"Lifecycle"}
    found = client.get("/logs", params={"search": "web researcher", "page_size": 100}).json()["items"]
    assert any(item["workspace_id"] == wid for item in found)      # names as the page shows them

    for workspace in (wid, copy):
        assert client.delete(f"/workspace/{workspace}").json()["status"] == "deleted"
    assert client.get(f"/workspace/{wid}/name").json()["name"] is None
    assert client.get("/logs", params={"search": wid}).json()["total"] == 0
    assert client.get(f"/workspace/{wid}/state").json()["timeline"] == []


def test_duplicate_copies_a_finished_run(client, fake_llm):
    fake_llm(responder(["coder"]))
    wid = new_id()
    run_prompt(client, wid)
    copy = client.post(f"/workspace/{wid}/duplicate").json()["workspace_id"]
    original = client.get(f"/workspace/{wid}/state").json()
    copied = client.get(f"/workspace/{copy}/state").json()
    assert copied["values"]["final_artifact"] == original["values"]["final_artifact"]
    assert copied["timeline"] == original["timeline"]
    assert client.post("/workspace/ws_does_not_exist/duplicate").status_code == 404


def test_logs_pagination_and_search(client, fake_llm):
    fake_llm(responder(["strategist", "communications"]))
    wid = new_id()
    run_prompt(client, wid)
    page = client.get("/logs", params={"search": wid, "page_size": 1, "page": 2}).json()
    assert page["page"] == 2 and len(page["items"]) == 1
    assert page["pages"] == page["total"] >= 4
    assert client.get("/logs", params={"search": "no-such-term-xyz"}).json()["total"] == 0


def test_mcp_server_crud_with_a_real_stdio_server(client):
    name = f"echo{uuid.uuid4().hex[:6]}"
    bad = client.post("/mcp/servers", json={"name": name, "transport": "stdio"})
    assert bad.status_code == 400
    assert client.post("/mcp/servers", json={"name": "Bad_Name", "transport": "stdio", "command": "x"}).status_code == 422

    created = client.post("/mcp/servers", json={
        "name": name, "transport": "stdio", "command": sys.executable, "args": [ECHO_SERVER],
    }).json()
    try:
        assert created["status"] == "connected"
        tools = {t["name"]: t for t in client.get("/mcp/tools").json()["tools"]}
        assert tools[f"{name}__echo"]["read_only"] is True
        assert tools[f"{name}__write_note"]["read_only"] is False

        servers = {s["name"]: s for s in client.get("/mcp/servers").json()["servers"]}
        assert servers[name]["status"] == "connected"
        assert client.post(f"/mcp/servers/{name}/reconnect").json()["status"] == "connected"

        disabled = client.post("/mcp/servers", json={
            "name": name, "transport": "stdio", "command": sys.executable, "args": [ECHO_SERVER], "enabled": False,
        }).json()
        assert disabled["status"] == "disabled"
        assert not any(t["server"] == name for t in client.get("/mcp/tools").json()["tools"])
    finally:
        assert client.delete(f"/mcp/servers/{name}").json()["status"] == "deleted"
    assert name not in {s["name"] for s in client.get("/mcp/servers").json()["servers"]}
    assert client.post(f"/mcp/servers/{name}/reconnect").status_code == 404


def test_memory_archivist_stores_searches_and_is_deleted_with_the_workspace(client):
    from core.agents.memory_archivist import run_memory_archivist

    wid = new_id()
    notes = "The billing service retries failed invoices three times before paging on-call."

    async def archive(prompt, context=""):
        state = {"workspace_id": wid, "user_prompt": prompt, "file_context": context}
        return (await run_memory_archivist(state)).artifact

    first = asyncio.run(archive("How are invoices retried?", notes))
    assert "billing service retries" in first
    asyncio.run(archive("again", notes))  # same text is stored once
    assert asyncio.run(archive("unrelated zebra question")).count("billing service") == 1  # recent-notes fallback

    other = asyncio.run(run_memory_archivist({"workspace_id": new_id(), "user_prompt": "invoices", "file_context": ""}))
    assert "No relevant historical context" in other.artifact  # notes are scoped per workspace

    client.delete(f"/workspace/{wid}")
    assert "No relevant historical context" in asyncio.run(archive("invoices"))


def test_result_history_paginates_repeated_outputs_and_forks_one_version(client, fake_llm):
    calls = fake_llm(responder(["strategist"]))
    wid = new_id()
    url = f"/workspace/{wid}/results"
    assert client.get(url).json() == {"items": [], "next": None}
    assert client.get(f"{url}?limit=0").status_code == 422

    # Same output, different requests, and intermediate checkpoints that
    # still hold the previous output.
    run_prompt(client, wid, "First plan")
    run_prompt(client, wid, "Second plan")
    first = client.get(f"{url}?limit=1").json()
    assert first["items"][0]["prompt"] == "Second plan"
    assert "artifact" not in first["items"][0]
    assert first["next"] == first["items"][0]["id"]
    second = client.get(url, params={"before": first["next"], "limit": 1}).json()
    assert second["next"] is None
    assert [row["prompt"] for row in second["items"]] == ["First plan"]
    result_id = second["items"][0]["id"]
    saved = client.get(f"{url}/{result_id}").json()
    assert set(saved) == {"prompt", "id", "artifact"}
    assert "Notes." in saved["artifact"]

    other = f"/workspace/{new_id()}/results/{result_id}"
    assert client.get(other).status_code == 404
    assert client.post(f"{other}/copy").status_code == 404
    count = len(calls)
    fork = client.post(f"{url}/{result_id}/copy")
    assert fork.status_code == 201, fork.text
    copied = fork.json()["workspace_id"]
    assert copied != wid and len(calls) == count
    assert client.get(f"/workspace/{wid}/state").json()["prompt"] == "Second plan"
    state = client.get(f"/workspace/{copied}/state").json()
    assert state["status"] == "completed" and state["prompt"] == "First plan"
    assert state["values"]["final_artifact"] == saved["artifact"]
    assert state["values"]["specialist_name"] == ["strategist"]
    assert len(client.get(f"/workspace/{copied}/results").json()["items"]) == 1
    client.delete(f"/workspace/{wid}")
    assert client.get(url).json()["items"] == []
    assert client.get(f"{url}/{result_id}").status_code == 404
    run_prompt(client, copied, "Continue the copy")
    assert len(client.get(f"/workspace/{copied}/results").json()["items"]) == 2
