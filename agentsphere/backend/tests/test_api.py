import io
import zipfile

import pytest
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import InMemorySaver

from core.graph import compile_graph
from main import create_app
from tests.fakes import FakePool

KEY = "test-key-123"


def _client(pool=None, graph=None, **kwargs) -> TestClient:
    app = create_app(use_lifespan=False)
    app.state.agentsphere_pool = pool
    app.state.agentsphere_graph = graph
    return TestClient(app, **kwargs)


@pytest.fixture
def client():
    return _client(FakePool(), compile_graph(InMemorySaver(), hitl_nodes=[]))


# ---------------------------------------------------------------------------
# Health and readiness
# ---------------------------------------------------------------------------
def test_health_needs_no_auth(monkeypatch):
    monkeypatch.setenv("AGENTSPHERE_API_KEY", KEY)
    c = _client()
    assert c.get("/healthz").json() == {"status": "ok"}
    assert c.get("/").status_code == 200


def test_readyz_reports_starting_without_db():
    assert _client().get("/readyz").status_code == 503


def test_readyz_ok(client):
    assert client.get("/readyz").status_code == 200


def test_endpoints_return_503_until_ready():
    assert _client().get("/agents").status_code == 503


# ---------------------------------------------------------------------------
# Authentication
# ---------------------------------------------------------------------------
def test_api_is_open_when_no_key_is_configured(client):
    assert client.get("/workspace/ws1/name").status_code == 200


def test_api_key_is_enforced_when_configured(client, monkeypatch):
    monkeypatch.setenv("AGENTSPHERE_API_KEY", KEY)
    assert client.get("/workspace/ws1/name").status_code == 401
    assert client.get("/workspace/ws1/name", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert client.get("/workspace/ws1/name", headers={"Authorization": f"Bearer {KEY}"}).status_code == 200
    assert client.get("/workspace/ws1/name", headers={"X-API-Key": KEY}).status_code == 200


# ---------------------------------------------------------------------------
# CORS and limits
# ---------------------------------------------------------------------------
def _preflight(client, origin):
    return client.options(
        "/workspaces",
        headers={"Origin": origin, "Access-Control-Request-Method": "GET"},
    )


def test_cors_allows_configured_origin_without_credentials(client):
    response = _preflight(client, "http://localhost:3000")
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"
    assert "access-control-allow-credentials" not in response.headers


def test_cors_rejects_other_origins(client):
    response = _preflight(client, "https://evil.example")
    assert "access-control-allow-origin" not in response.headers


def test_request_body_limit(monkeypatch):
    monkeypatch.setenv("MAX_REQUEST_BYTES", "2048")
    c = _client(FakePool(), object())
    big = {"workspace_id": "ws1", "destination": "d", "files": [{"path": "a.txt", "content": "x" * 5000}]}
    assert c.post("/deploy/export", json=big).status_code == 413


@pytest.mark.parametrize("bad", ["bad%20id", "a.b", "x" * 129])
def test_workspace_ids_are_validated(client, bad):
    assert client.get(f"/workspace/{bad}/name").status_code == 422


# ---------------------------------------------------------------------------
# Errors never leak internals
# ---------------------------------------------------------------------------
def test_unhandled_errors_are_generic():
    def explode(query, params):
        raise RuntimeError("password=hunter2 at db.internal:5432")

    c = _client(FakePool(explode), object(), raise_server_exceptions=False)
    response = c.get("/workspace/ws1/name")
    assert response.status_code == 500
    body = response.text
    assert "hunter2" not in body and "db.internal" not in body
    assert "error_id" in response.json()


# ---------------------------------------------------------------------------
# Agent registry
# ---------------------------------------------------------------------------
def _agent(**overrides):
    return {
        "system_prompt": "You are helpful.",
        "model": "groq:openai/gpt-oss-120b",
        "temperature": 0.2,
        "tools": [],
        **overrides,
    }


def test_update_unknown_agent_is_404(client):
    assert client.put("/agents/hacker", json=_agent()).status_code == 404


def test_update_agent_rejects_other_providers(client):
    response = client.put("/agents/coder", json=_agent(model="openai:gpt-4o"))
    assert response.status_code == 400
    assert "Groq" in response.json()["detail"]


def test_update_agent_rejects_unknown_tools(client):
    assert client.put("/agents/coder", json=_agent(tools=["evil__rm"])).status_code == 400


def test_update_agent_validates_ranges(client):
    assert client.put("/agents/coder", json=_agent(temperature=5)).status_code == 422
    assert client.put("/agents/coder", json=_agent(system_prompt="")).status_code == 422


def test_update_agent_writes_parameterised_sql():
    row = {"id": "coder", "system_prompt": "p", "model": "groq:openai/gpt-oss-120b", "temperature": 0.2}
    pool = FakePool(lambda q, p: [row] if "UPDATE agent_registry" in q else [])
    c = _client(pool, object())
    assert c.put("/agents/coder", json=_agent()).json()["id"] == "coder"
    query, params = pool.queries[-1]
    assert params[-1] == "coder" and "%s" in query


# ---------------------------------------------------------------------------
# MCP registration
# ---------------------------------------------------------------------------
def test_stdio_registration_is_disabled_by_default(client):
    response = client.post(
        "/mcp/servers", json={"name": "shell", "transport": "stdio", "command": "bash", "args": ["-c", "id"]}
    )
    assert response.status_code == 400
    assert "MCP_ALLOW_STDIO" in response.json()["detail"]


def test_mcp_names_are_validated(client):
    response = client.post("/mcp/servers", json={"name": "Bad_Name", "transport": "http", "url": "https://x"})
    assert response.status_code == 422


def test_mcp_http_to_metadata_service_is_refused(client):
    response = client.post(
        "/mcp/servers", json={"name": "meta", "transport": "http", "url": "http://169.254.169.254/latest"}
    )
    assert response.status_code == 400


def test_mcp_secret_env_vars_are_refused(client, monkeypatch):
    monkeypatch.setenv("MCP_ALLOW_STDIO", "true")
    response = client.post(
        "/mcp/servers",
        json={"name": "files", "transport": "stdio", "command": "npx", "env_vars": ["DATABASE_URL"]},
    )
    assert response.status_code == 400


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------
def test_export_returns_zip(client):
    response = client.post(
        "/deploy/export",
        json={
            "workspace_id": "ws1",
            "destination": "site",
            "files": [{"path": "index.html", "content": "<p>"}],
        },
    )
    assert response.status_code == 200
    assert response.headers["x-agentsphere-export-files"] == "1"
    assert 'filename="agentsphere-site.zip"' in response.headers["content-disposition"]
    assert zipfile.ZipFile(io.BytesIO(response.content)).namelist() == ["index.html"]


@pytest.mark.parametrize(
    "payload",
    [
        {"workspace_id": "../x", "destination": "site", "files": [{"path": "a", "content": ""}]},
        {"workspace_id": "ws1", "destination": "../../etc", "files": [{"path": "a", "content": ""}]},
        {"workspace_id": "ws1", "destination": "site", "files": []},
    ],
)
def test_export_validates_ids(client, payload):
    assert client.post("/deploy/export", json=payload).status_code == 422


def test_export_rejects_zip_slip(client):
    response = client.post(
        "/deploy/export",
        json={"workspace_id": "ws1", "destination": "site", "files": [{"path": "../../x.sh", "content": ""}]},
    )
    assert response.status_code == 400


# ---------------------------------------------------------------------------
# Workspace state
# ---------------------------------------------------------------------------
def test_state_of_new_workspace_is_empty(client):
    body = client.get("/workspace/fresh/state").json()
    assert body["type"] == "REHYDRATE_STATE"
    assert body["pending_approvals"] == []
