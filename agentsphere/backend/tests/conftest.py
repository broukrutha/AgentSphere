import os

import pytest

# Never let a developer's real .env leak into tests.
os.environ["AGENTSPHERE_NO_DOTENV"] = "1"
for _name in (
    "AGENTSPHERE_API_KEY",
    "MCP_ALLOW_STDIO",
    "MCP_ALLOW_PRIVATE_NETWORK",
    "HITL_NODES",
    "AWS_S3_BUCKET",
    "GROQ_MODEL_OVERRIDE",
    "EXPOSE_ERROR_DETAILS",
):
    os.environ.pop(_name, None)

from core import common, db  # noqa: E402
from core.mcp_client import get_mcp  # noqa: E402
from tests.fakes import FakeLLM  # noqa: E402


@pytest.fixture
def fake_llm():
    """Install a scripted LLM client for the duration of a test."""
    llm = FakeLLM()
    previous = common.set_client(llm)
    try:
        yield llm
    finally:
        common.set_client(previous)


@pytest.fixture(autouse=True)
def _isolate_globals(monkeypatch):
    """No test may reach a real database or keep MCP state around."""
    previous_pool = db.get_pool()
    db.set_pool(None)
    mcp = get_mcp()
    saved = (dict(mcp._tools), dict(mcp._sessions), dict(mcp.status))
    yield
    mcp._tools, mcp._sessions, mcp.status = saved[0], saved[1], saved[2]
    db.set_pool(previous_pool)
