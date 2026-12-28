import io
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


class _FakeCursor:
    def __init__(self, log):
        self.log = log

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        self.log.append((sql, params))

    async def fetchone(self):
        sql, params = self.log[-1]
        return {"id": params[-1], "system_prompt": params[0], "model": params[1],
                "temperature": params[2], "tools": params[3], "enabled": True, "updated_at": None}


class _FakePool:
    def __init__(self):
        self.log = []

    def connection(self):
        pool = self

        class _Conn:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

            def cursor(self):
                return _FakeCursor(pool.log)

        return _Conn()


@pytest.mark.parametrize("model", ["groq:openai/gpt-oss-120b", "openai/gpt-oss-20b", "gpt-4o",
                                   "ollama:llama3", "anthropic:claude", ""])
def test_update_agent_rejects_openai_and_unknown_models(client, monkeypatch, model):
    monkeypatch.setattr(main.app.state, "agentsphere_pool", _FakePool(), raising=False)
    response = client.put(
        "/agents/coder",
        json={"system_prompt": "x", "model": model, "temperature": 0.2, "tools": []},
    )
    assert response.status_code in (400, 422)
    if response.status_code == 400:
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
    monkeypatch.setattr(main.app.state, "agentsphere_pool", pool, raising=False)
    response = client.put(
        "/agents/coder",
        json={"system_prompt": "x", "model": model, "temperature": 0.2, "tools": []},
    )
    assert response.status_code == 200, response.text
    assert response.json()["model"] == stored
    assert pool.log[-1][1][1] == stored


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
    monkeypatch.setattr(main.app.state, "agentsphere_pool", None, raising=False)
    assert client.get("/agents").status_code == 503
    assert client.get("/workspaces").status_code == 503


@pytest.mark.parametrize("bad", ["../etc/passwd", "/abs/path.py", "C:/win.py", "a/../../b.py", ""])
def test_safe_artifact_path_rejects_escapes(bad):
    with pytest.raises(ValueError):
        main._safe_artifact_path(bad)


def test_safe_artifact_path_normalizes():
    assert main._safe_artifact_path("./src\\app.py") == "src/app.py"


def test_build_zip_rejects_duplicates():
    files = [main.DeploymentFile(path="a.py", content="1"), main.DeploymentFile(path="./a.py", content="2")]
    with pytest.raises(HTTPException) as exc:
        main._build_deployment_zip(files)
    assert exc.value.status_code == 400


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


def test_deploy_export_rejects_bad_destination(client):
    response = client.post(
        "/deploy/export",
        json={"workspace_id": "w", "destination": "../prod", "files": [{"path": "a", "content": ""}]},
    )
    assert response.status_code == 400


def test_download_never_uploads_even_when_s3_is_configured(client, monkeypatch):
    import boto3
    from types import SimpleNamespace

    sent = []
    monkeypatch.setenv("AWS_S3_BUCKET", "example")
    monkeypatch.setattr(boto3, "client", lambda service: SimpleNamespace(put_object=lambda **kw: sent.append(kw)))
    request = {"workspace_id": "ws_123", "destination": "staging",
               "files": [{"path": "test.txt", "content": "notes"}]}
    response = client.post("/deploy/export", json={**request, "delivery": "download"})
    assert response.headers["content-type"] == "application/zip"
    assert not sent
    assert client.get("/health").json()["s3_enabled"]
    response = client.post("/deploy/export", json={**request, "delivery": "s3"})
    assert response.json()["mode"] == "s3"
    assert len(sent) == 1 and sent[0]["Bucket"] == "example"
    monkeypatch.delenv("AWS_S3_BUCKET")
    assert client.post("/deploy/export", json={**request, "delivery": "s3"}).status_code == 503
