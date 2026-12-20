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


def test_update_agent_rejects_non_groq_model(client, monkeypatch):
    monkeypatch.setattr(main.app.state, "agentsphere_pool", object(), raising=False)
    response = client.put(
        "/agents/coder",
        json={"system_prompt": "x", "model": "gemini:gemini-2.5-flash", "temperature": 0.2, "tools": []},
    )
    assert response.status_code == 400
    assert "Groq" in response.json()["detail"]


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


def test_depths_from_plan_matches_parallel_shape():
    assert main._depths_from_plan([["web_researcher", "coder"], "qa_reviewer"]) == {
        "web_researcher": 1,
        "coder": 1,
        "qa_reviewer": 2,
    }


def test_run_locks_are_shared_while_held_and_released_when_idle():
    import gc

    lock = main._get_run_lock("ws_lock_test")
    assert main._get_run_lock("ws_lock_test") is lock  # second tab gets the same lock
    del lock
    gc.collect()
    assert "ws_lock_test" not in main._run_locks
