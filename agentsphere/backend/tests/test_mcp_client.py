"""MCP manager: real stdio server round-trip plus isolated unit checks."""
import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import core.mcp_client as mcp_client
from core.mcp_client import McpManager, McpTool

ECHO_SERVER = str(Path(__file__).parent / "fixtures" / "echo_mcp_server.py")


def echo_config(name="echo"):
    return {"name": name, "transport": "stdio", "command": sys.executable, "args": [ECHO_SERVER], "env_vars": []}


def test_real_stdio_server_lists_and_calls_tools():
    async def scenario():
        manager = McpManager()
        await manager.connect(echo_config())
        try:
            assert manager.status["echo"] == "connected"
            tools = {t.qualified_name: t for t in manager.list_tools()}
            assert set(tools) == {"echo__echo", "echo__write_note"}
            assert tools["echo__echo"].read_only is True
            assert tools["echo__write_note"].read_only is False  # unknown => needs approval
            assert await manager.call("echo__echo", {"text": "hello"}) == "hello"
            specs = manager.openai_specs(["echo__echo", "missing__tool"])
            assert [s["function"]["name"] for s in specs] == ["echo__echo"]
        finally:
            await manager.disconnect("echo")
        assert manager.list_tools() == []
        assert "echo" not in manager.status

    asyncio.run(scenario())


def test_failing_server_reports_error_status():
    async def scenario():
        manager = McpManager()
        await manager.connect({"name": "broken", "transport": "stdio", "command": "/nonexistent/binary", "args": []})
        status = manager.status["broken"]
        await manager.stop()
        return status

    assert asyncio.run(scenario()).startswith("error")


def test_stdio_only_passes_named_env_vars(monkeypatch):
    monkeypatch.setenv("BRAVE_API_KEY", "brave-secret")
    monkeypatch.setenv("DATABASE_URL", "postgres://do-not-leak")
    captured = {}
    monkeypatch.setattr(mcp_client, "stdio_client", lambda params: captured.setdefault("params", params))
    McpManager()._transport({"name": "b", "transport": "stdio", "command": "npx", "args": ["x"],
                             "env_vars": ["BRAVE_API_KEY", "NOT_SET"]})
    assert captured["params"].env == {"BRAVE_API_KEY": "brave-secret"}


def test_http_transport_sends_bearer_token_from_named_env(monkeypatch):
    monkeypatch.setenv("MY_TOKEN", "t0k")
    captured = {}
    monkeypatch.setattr(mcp_client, "streamablehttp_client",
                        lambda url, headers: captured.update(url=url, headers=headers))
    McpManager()._transport({"name": "h", "transport": "http", "url": "https://x/mcp", "auth_env": "MY_TOKEN"})
    assert captured == {"url": "https://x/mcp", "headers": {"Authorization": "Bearer t0k"}}


def _manager_with_fake_session(result):
    manager = McpManager()
    manager._tools["s__t"] = McpTool("s__t", "s", "t", "d" * 2000, {"type": "object"}, True)

    async def call_tool(name, args):
        return result

    manager._sessions["s"] = SimpleNamespace(call_tool=call_tool)
    return manager


def test_call_prefixes_errors_and_truncates(monkeypatch):
    monkeypatch.setattr(mcp_client, "MAX_TOOL_OUTPUT", 10)
    ok = SimpleNamespace(content=[SimpleNamespace(text="abcdefghijklmnop")], isError=False)
    assert asyncio.run(_manager_with_fake_session(ok).call("s__t", {})) == "abcdefghij"
    err = SimpleNamespace(content=[SimpleNamespace(text="bad")], isError=True)
    assert asyncio.run(_manager_with_fake_session(err).call("s__t", {})) == "ERROR: bad"


def test_openai_spec_description_is_capped():
    manager = _manager_with_fake_session(None)
    spec = manager.openai_specs(["s__t"])[0]["function"]
    assert len(spec["description"]) == 1000
