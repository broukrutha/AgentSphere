"""Integration tests against a real Postgres (checkpointer, schema, SQL).

Skipped unless TEST_DATABASE_URL points at a disposable database, e.g.
    TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test
CI runs them with a Postgres service container.
"""

import os
import uuid

import httpx
import pytest
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

from core import db
from core.agents import AGENT_DEFAULTS
from core.graph import compile_graph
from core.registry import configure_registry
from main import create_app

DATABASE_URL = os.getenv("TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL is not set"),
]


@pytest.fixture
async def backend():
    pool = db.build_pool(DATABASE_URL)
    await pool.open(wait=True)
    try:
        checkpointer = AsyncPostgresSaver(pool)
        await checkpointer.setup()
        await db.ensure_schema(pool, AGENT_DEFAULTS)
        db.set_pool(pool)
        configure_registry(pool)
        app = create_app(use_lifespan=False)
        app.state.agentsphere_pool = pool
        app.state.agentsphere_graph = compile_graph(checkpointer, hitl_nodes=[])
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            yield app, client
    finally:
        db.set_pool(None)
        await pool.close()


def _inputs(workspace_id):
    return {
        "user_prompt": "build it",
        "file_context": "",
        "mode": "creator",
        "rerun_target": "",
        "agent_tasks": {},
        "workspace_id": workspace_id,
    }


async def test_schema_is_idempotent_and_seeds_the_registry(backend):
    _, client = backend
    await db.ensure_schema(db.get_pool(), AGENT_DEFAULTS)  # second run is a no-op
    agents = (await client.get("/agents")).json()["agents"]
    assert {a["id"] for a in agents} >= {"coder", "strategist"}


async def test_workspace_lifecycle(backend, fake_llm):
    app, client = backend
    fake_llm.plan = {"execution_queue": [["coder", "strategist"]], "agent_tasks": {}, "reasoning": "r"}
    workspace = f"ws_{uuid.uuid4().hex[:12]}"
    graph = app.state.agentsphere_graph
    await graph.ainvoke(_inputs(workspace), {"configurable": {"thread_id": workspace}})

    assert (await client.put(f"/workspace/{workspace}/name", json={"name": "Demo"})).json()["name"] == "Demo"
    listed = (await client.get("/workspaces")).json()
    rows = listed["workspaces"] if isinstance(listed, dict) else listed
    mine = next(r for r in rows if r["thread_id"] == workspace)
    assert mine["name"] == "Demo" and mine["tokens"] == 90 and mine["completed"] is True

    state = (await client.get(f"/workspace/{workspace}/state")).json()
    assert "### coder/main.py" in state["values"]["final_artifact"]

    copy = (await client.post(f"/workspace/{workspace}/duplicate")).json()["workspace_id"]
    copied_state = (await client.get(f"/workspace/{copy}/state")).json()
    assert copied_state["values"]["final_artifact"] == state["values"]["final_artifact"]
    assert (await client.get(f"/workspace/{copy}/name")).json()["name"] == "Demo (copy)"

    assert (await client.delete(f"/workspace/{workspace}")).status_code == 200
    assert (await client.get(f"/workspace/{workspace}/state")).json()["values"]["final_artifact"] == ""
    assert (await client.get(f"/workspace/{workspace}/name")).json()["name"] is None
    # The copy is independent of the deleted original.
    assert (await client.get(f"/workspace/{copy}/state")).json()["values"]["final_artifact"] == state[
        "values"
    ]["final_artifact"]
    await client.delete(f"/workspace/{copy}")

    assert (await client.post("/workspace/ws_missing_xyz/duplicate")).status_code == 404


async def test_logs_search_treats_wildcards_literally(backend):
    _, client = backend
    response = await client.get("/logs", params={"search": "100%_done"})
    assert response.status_code == 200


async def test_readiness_with_database(backend):
    _, client = backend
    assert (await client.get("/readyz")).status_code == 200
