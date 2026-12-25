import io
import sys
import types
import zipfile

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client(monkeypatch):
    # No `with` block: the lifespan (database connection) never runs.
    return TestClient(main.app)


def test_health_reports_starting_without_database(client):
    data = client.get("/health").json()
    assert data["service"] == "agentsphere"
    assert data["status"] == "starting"
    assert "coder" in data["agents"]
    assert client.get("/").status_code == 200


def test_health_calls_provider_status_once(client, monkeypatch):
    calls = 0
    real = main.provider_status

    def counting():
        nonlocal calls
        calls += 1
        return real()

    monkeypatch.setattr(main, "provider_status", counting)
    res = client.get("/health")
    assert res.status_code == 200
    assert calls == 1


class _FakeTransaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class _FakeCursor:
    def __init__(self, log, rows=None, fetchone_seq=None, return_none=False):
        self.log = log
        self.rows = list(rows or [])
        self.fetchone_seq = list(fetchone_seq) if fetchone_seq is not None else None
        self.return_none = return_none

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        self.log.append((sql, params))

    async def fetchone(self):
        if self.fetchone_seq is not None:
            return self.fetchone_seq.pop(0) if self.fetchone_seq else None
        if self.return_none:
            return None
        sql, params = self.log[-1]
        if "INSERT INTO mcp_servers" in sql:
            return {
                "name": params[0],
                "transport": params[1],
                "command": params[2],
                "args": params[3],
                "url": params[4],
                "env_vars": params[5],
                "auth_env": params[6],
                "enabled": params[7],
            }
        return {"id": params[-1], "system_prompt": params[0], "model": params[1],
                "temperature": params[2], "tools": params[3], "enabled": True, "updated_at": None}

    async def fetchall(self):
        return list(self.rows)


class _FakePool:
    def __init__(self, rows=None, fetchone_seq=None, return_none=False, raise_exc=None):
        self.log = []
        self.rows = rows
        self.fetchone_seq = fetchone_seq
        self.return_none = return_none
        self.raise_exc = raise_exc

    def connection(self):
        pool = self

        class _Conn:
            async def __aenter__(self):
                if pool.raise_exc is not None:
                    raise pool.raise_exc
                return self

            async def __aexit__(self, *exc):
                return False

            def transaction(self):
                return _FakeTransaction()

            async def execute(self, sql, params=None):
                pool.log.append((sql, params))

            def cursor(self):
                return _FakeCursor(
                    pool.log,
                    rows=pool.rows,
                    fetchone_seq=pool.fetchone_seq,
                    return_none=pool.return_none,
                )

        return _Conn()


class _FakeMcp:
    def __init__(self, tools=None):
        self._tools = dict(tools or {})
        self.status = {}
        self.connected = []
        self.disconnected = []

    def get(self, name):
        return self._tools.get(name)

    async def connect(self, cfg):
        self.connected.append(cfg)
        self.status[cfg["name"]] = "connected"

    async def disconnect(self, name):
        self.disconnected.append(name)
        self.status.pop(name, None)


# --- CSRF / Origin & CORS ---------------------------------------------------------

@pytest.mark.parametrize("method,path", [
    ("POST", "/deploy/export"),
    ("PUT", "/agents/coder"),
    ("DELETE", "/mcp/servers/demo"),
    ("PATCH", "/agents/coder"),
])
def test_cross_origin_state_changing_requests_are_rejected(client, method, path):
    response = client.request(method, path, headers={"Origin": "https://evil.example"})
    assert response.status_code == 403
    assert response.json() == {"detail": "Origin not allowed."}


def test_allowed_origin_is_case_insensitive_and_cors_exposes_headers(client, monkeypatch):
    monkeypatch.delenv("AWS_S3_BUCKET", raising=False)
    response = client.post(
        "/deploy/export",
        headers={"Origin": "HTTP://LocalHost:3000/"},
        json={
            "workspace_id": "ws_test",
            "destination": "staging",
            "files": [{"path": "a.py", "content": "1"}],
        },
    )
    assert response.status_code == 200
    assert "content-disposition" in response.headers.get("access-control-expose-headers", "").lower()
    assert "x-agentsphere-export-files" in response.headers.get("access-control-expose-headers", "").lower()


def test_origin_allowed_normalizes_scheme_and_host():
    assert main._origin_allowed("HTTP://LOCALHOST:3000/") is True
    assert main._origin_allowed(None) is True
    assert main._origin_allowed("https://evil.example") is False
    assert main._origin_allowed("") is False


def test_cors_disables_credentials_when_wildcard():
    # Default config has explicit origins, so credentials are enabled.
    cors_mw = next(m for m in main.app.user_middleware if m.cls.__name__ == "CORSMiddleware")
    assert cors_mw.kwargs["allow_credentials"] == ("*" not in main._allowed_origins)
    assert "Content-Disposition" in cors_mw.kwargs["expose_headers"]
    assert "X-AgentSphere-Export-Files" in cors_mw.kwargs["expose_headers"]


# --- Agents -----------------------------------------------------------------------

@pytest.mark.parametrize("model", ["groq:openai/gpt-oss-120b", "openai/gpt-oss-20b", "gpt-4o",
                                   "ollama:llama3", "anthropic:claude", ""])
def test_update_agent_rejects_openai_and_unknown_models(client, monkeypatch, model):
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", _FakePool())
    response = client.put(
        "/agents/coder",
        json={"system_prompt": "x", "model": model, "temperature": 0.2, "tools": []},
    )
    expected = 422 if model == "" else 400
    assert response.status_code == expected
    if expected == 400:
        assert "Groq and Gemini" in response.json()["detail"]


@pytest.mark.parametrize("model, stored", [
    ("gemini:gemini-2.5-flash", "gemini:gemini-2.5-flash"),
    ("google:gemini-2.5-pro", "gemini:gemini-2.5-pro"),
    ("models/gemini-flash-latest", "gemini:gemini-flash-latest"),
    ("GROQ: llama-3.1-8b-instant", "groq:llama-3.1-8b-instant"),
    ("qwen/qwen3-32b", "groq:qwen/qwen3-32b"),
])
def test_update_agent_accepts_and_normalizes_groq_and_gemini(client, monkeypatch, model, stored):
    pool = _FakePool()
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", pool)
    response = client.put(
        "/agents/coder",
        json={"system_prompt": "x", "model": model, "temperature": 0.2, "tools": []},
    )
    assert response.status_code == 200, response.text
    assert response.json()["model"] == stored
    assert pool.log[-1][1][1] == stored


def test_update_agent_validation_errors_and_tool_dedup(client, monkeypatch):
    fake_mcp = _FakeMcp(tools={"srv__read": object(), "srv__write": object()})
    monkeypatch.setattr(main, "get_mcp", lambda: fake_mcp)

    # Whitespace-only system_prompt -> 400
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", _FakePool())
    res = client.put(
        "/agents/coder",
        json={"system_prompt": "   \n\t ", "model": "groq:llama-3.3-70b-versatile", "temperature": 0.2, "tools": []},
    )
    assert res.status_code == 400

    # Disconnected tool -> 400
    res = client.put(
        "/agents/coder",
        json={"system_prompt": "ok", "model": "groq:llama-3.3-70b-versatile", "temperature": 0.2, "tools": ["ghost__op"]},
    )
    assert res.status_code == 400
    assert "ghost__op" in res.json()["detail"]

    # Missing agent -> 404
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", _FakePool(return_none=True))
    res = client.put(
        "/agents/missing",
        json={"system_prompt": "ok", "model": "groq:llama-3.3-70b-versatile", "temperature": 0.2, "tools": []},
    )
    assert res.status_code == 404

    # Tools deduplicated preserving order
    pool = _FakePool()
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", pool)
    res = client.put(
        "/agents/coder",
        json={
            "system_prompt": "  keep me  ",
            "model": "groq:llama-3.3-70b-versatile",
            "temperature": 0.2,
            "tools": ["srv__write", "srv__read", "srv__write"],
        },
    )
    assert res.status_code == 200
    assert pool.log[-1][1][0] == "keep me"
    assert pool.log[-1][1][3] == '["srv__write", "srv__read"]'


# --- Health / readiness -----------------------------------------------------------

def test_health_reports_providers_and_search_without_calling_a_model(client, monkeypatch):
    data = client.get("/health").json()
    assert data["llm_ready"] is True
    assert data["providers"]["groq"]["configured"] and data["providers"]["gemini"]["configured"]
    assert data["providers"]["gemini"]["strong"] == "gemini:gemini-flash-latest"
    assert data["search"] == ["gemini", "groq"]

    monkeypatch.delenv("GEMINI_API_KEY")
    monkeypatch.delenv("GROQ_API_KEY")
    data = client.get("/health").json()
    assert data["llm_ready"] is False
    assert data["search"] == []
    assert data["providers"]["gemini"]["key_env"] == "GEMINI_API_KEY"


def test_endpoints_return_503_until_database_is_ready(client, monkeypatch):
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", None)
    assert client.get("/agents").status_code == 503
    assert client.get("/workspaces").status_code == 503


# --- Workspace ID validation ------------------------------------------------------

@pytest.mark.parametrize("bad_id", ["bad.id", "bad:id", "a" * 129, "bad id"])
def test_workspace_endpoints_reject_invalid_ids(client, monkeypatch, bad_id):
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", _FakePool())
    assert client.get(f"/workspace/{bad_id}/name").status_code == 400
    assert client.put(f"/workspace/{bad_id}/name", json={"name": "Test"}).status_code == 400
    assert client.post(f"/workspace/{bad_id}/duplicate").status_code == 400
    assert client.get(f"/workspace/{bad_id}/state").status_code == 400
    assert client.delete(f"/workspace/{bad_id}").status_code == 400


# --- Logs -------------------------------------------------------------------------

def test_logs_escapes_wildcards_and_sanitizes_errors(client, monkeypatch):
    pool = _FakePool(fetchone_seq=[{"count": 0}], rows=[])
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", pool)
    res = client.get("/logs", params={"search": r"100%_test\x"})
    assert res.status_code == 200
    count_sql, count_params = next((s, p) for s, p in pool.log if "COUNT(*)" in s)
    assert "ESCAPE '\\'" in count_sql
    assert count_params[0] == r"%100\%\_test\\x%"

    failing_pool = _FakePool(raise_exc=RuntimeError("secret-db-dsn"))
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", failing_pool)
    res = client.get("/logs")
    assert res.status_code == 500
    assert "secret-db-dsn" not in res.json()["detail"]


# --- MCP endpoints security -------------------------------------------------------

def test_mcp_upsert_clears_inactive_fields_and_validates_config(client, monkeypatch):
    fake_mcp = _FakeMcp()
    pool = _FakePool()
    monkeypatch.setattr(main, "get_mcp", lambda: fake_mcp)
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", pool)
    monkeypatch.setattr(main, "validate_mcp_server_config", lambda cfg: None)

    # Switching to http clears command, args, env_vars.
    res = client.post(
        "/mcp/servers",
        json={
            "name": "srv",
            "transport": "http",
            "command": "python",
            "args": ["-m", "foo"],
            "env_vars": ["API_KEY"],
            "url": "https://mcp.example.com/mcp",
            "auth_env": "MCP_TOKEN",
            "enabled": False,
        },
    )
    assert res.status_code == 200
    params = pool.log[-1][1]
    assert params[2] is None and params[3] == "[]" and params[5] == "[]"
    assert params[4] == "https://mcp.example.com/mcp" and params[6] == "MCP_TOKEN"

    # Switching to stdio clears url and auth_env.
    res = client.post(
        "/mcp/servers",
        json={
            "name": "srv",
            "transport": "stdio",
            "command": "python",
            "args": ["srv.py"],
            "env_vars": ["MY_VAR"],
            "url": "https://leftover.example.com",
            "auth_env": "LEFTOVER_TOKEN",
            "enabled": False,
        },
    )
    assert res.status_code == 200
    params = pool.log[-1][1]
    assert params[4] is None and params[6] is None
    assert params[2] == "python" and params[3] == '["srv.py"]' and params[5] == '["MY_VAR"]'


def test_mcp_upsert_rejects_secret_env_and_ssrf_url(client, monkeypatch):
    fake_mcp = _FakeMcp()
    monkeypatch.setattr(main, "get_mcp", lambda: fake_mcp)
    monkeypatch.setitem(main.app.state._state, "agentsphere_pool", _FakePool())

    # Secret env var rejected (real validate_mcp_server_config)
    res = client.post(
        "/mcp/servers",
        json={
            "name": "badenv",
            "transport": "stdio",
            "command": "python",
            "env_vars": ["DATABASE_URL"],
        },
    )
    assert res.status_code == 400

    # Secret auth_env rejected
    res = client.post(
        "/mcp/servers",
        json={
            "name": "badauth",
            "transport": "http",
            "url": "https://mcp.example.com/mcp",
            "auth_env": "GROQ_API_KEY",
        },
    )
    assert res.status_code == 400

    # SSRF private/loopback URL rejected
    res = client.post(
        "/mcp/servers",
        json={
            "name": "ssrf",
            "transport": "http",
            "url": "http://169.254.169.254/latest/meta-data/",
        },
    )
    assert res.status_code == 400


def test_mcp_reconnect_disabled_returns_409_and_delete_missing_returns_404(client, monkeypatch):
    fake_mcp = _FakeMcp()
    monkeypatch.setattr(main, "get_mcp", lambda: fake_mcp)

    # Disabled reconnect -> 409
    monkeypatch.setitem(
        main.app.state._state,
        "agentsphere_pool",
        _FakePool(fetchone_seq=[{"name": "srv", "transport": "http", "url": "https://example.com", "enabled": False}]),
    )
    res = client.post("/mcp/servers/srv/reconnect")
    assert res.status_code == 409

    # Delete missing -> 404
    monkeypatch.setitem(
        main.app.state._state,
        "agentsphere_pool",
        _FakePool(fetchone_seq=[None]),
    )
    res = client.delete("/mcp/servers/missing")
    assert res.status_code == 404


# --- Deployment export ------------------------------------------------------------

@pytest.mark.parametrize("bad", [
    "../etc/passwd", "/abs/path.py", "C:/win.py", "a/../../b.py", "",
    "a\x00b.py", "a\nb.py", "a\x7fb.py", "src/app.py ", "src/app.py.", "dir /app.py",
])
def test_safe_artifact_path_rejects_escapes(bad):
    with pytest.raises(ValueError):
        main._safe_artifact_path(bad)


def test_safe_artifact_path_normalizes():
    assert main._safe_artifact_path("./src\\app.py") == "src/app.py"


def test_build_zip_rejects_duplicates_case_insensitively():
    files = [main.DeploymentFile(path="a.py", content="1"), main.DeploymentFile(path="./A.py", content="2")]
    with pytest.raises(HTTPException) as exc:
        main._build_deployment_zip(files)
    assert exc.value.status_code == 400


def test_build_zip_enforces_file_and_package_size_caps():
    # Multibyte UTF-8: under 5M chars, over 5M bytes -> 413
    multibyte = "\u20ac" * 1_700_000  # 3 bytes/char = 5.1 MB UTF-8
    with pytest.raises(HTTPException) as exc:
        main._build_deployment_zip([main.DeploymentFile(path="big.txt", content=multibyte)])
    assert exc.value.status_code == 413

    # Total package > 20 MB -> 413
    chunk = "x" * 4_500_000
    files = [main.DeploymentFile(path=f"f{i}.txt", content=chunk) for i in range(5)]
    with pytest.raises(HTTPException) as exc:
        main._build_deployment_zip(files)
    assert exc.value.status_code == 413


def test_deploy_export_returns_zip(client, monkeypatch):
    monkeypatch.delenv("AWS_S3_BUCKET", raising=False)
    response = client.post(
        "/deploy/export",
        json={
            "workspace_id": "ws_test",
            "destination": "staging",
            "files": [{"path": "src/app.py", "content": "print(1)"}],
        },
    )
    assert response.status_code == 200
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert archive.read("src/app.py") == b"print(1)"


def test_deploy_export_rejects_bad_destination_and_workspace_id(client):
    res = client.post(
        "/deploy/export",
        json={"workspace_id": "w", "destination": "../prod", "files": [{"path": "a", "content": ""}]},
    )
    assert res.status_code == 400
    for bad_ws in ("../other", "a/b", "ws.1", "x" * 129):
        res = client.post(
            "/deploy/export",
            json={"workspace_id": bad_ws, "destination": "prod", "files": [{"path": "a.py", "content": ""}]},
        )
        assert res.status_code == 400


def test_deploy_export_rejects_oversized_body_with_413(client):
    res = client.post(
        "/deploy/export",
        content=b"{}",
        headers={
            "Content-Type": "application/json",
            "Content-Length": str(main.DEPLOY_EXPORT_MAX_BODY_BYTES + 1),
        },
    )
    assert res.status_code == 413


def test_deploy_export_s3_success_missing_boto3_and_sanitized_failure(client, monkeypatch):
    monkeypatch.setenv("AWS_S3_BUCKET", "my-secret-bucket")
    monkeypatch.setenv("AWS_S3_PREFIX", "exports/")
    monkeypatch.setattr(main, "_s3_client", None)
    monkeypatch.setattr(main, "_s3_client_key", None)

    captured = {}

    class _OkClient:
        def put_object(self, **kwargs):
            captured.update(kwargs)

    fake_boto3 = types.ModuleType("boto3")
    fake_boto3.client = lambda service: _OkClient()
    monkeypatch.setitem(sys.modules, "boto3", fake_boto3)

    payload = {
        "workspace_id": "ws_test",
        "destination": "staging",
        "files": [{"path": "src/app.py", "content": "print(1)"}],
    }
    res = client.post("/deploy/export", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["mode"] == "s3"
    assert body["bucket"] == "my-secret-bucket"
    assert body["key"] == "exports/ws_test/staging.zip"
    assert captured["Bucket"] == "my-secret-bucket"
    assert captured["ContentType"] == "application/zip"

    # Failure -> 502 with sanitized detail (no bucket/key/exception leak)
    class _FailingClient:
        def put_object(self, **kwargs):
            raise RuntimeError("AWS secret credentials boom")

    failing_boto3 = types.ModuleType("boto3")
    failing_boto3.client = lambda service: _FailingClient()
    monkeypatch.setitem(sys.modules, "boto3", failing_boto3)
    res = client.post("/deploy/export", json=payload)
    assert res.status_code == 502
    detail = res.json()["detail"]
    assert "my-secret-bucket" not in detail
    assert "exports/ws_test" not in detail
    assert "AWS secret credentials boom" not in detail

    # ImportError -> 503
    monkeypatch.setitem(sys.modules, "boto3", None)
    res = client.post("/deploy/export", json=payload)
    assert res.status_code == 503


def test_depths_from_plan_matches_parallel_shape():
    assert main._depths_from_plan([["web_researcher", "coder"], "qa_reviewer"]) == {
        "web_researcher": 1,
        "coder": 1,
        "qa_reviewer": 2,
    }
    assert main._depth_occurrences_from_plan(["coder", "qa_reviewer", "coder"]) == {
        "coder": [1, 3],
        "qa_reviewer": [2],
    }
