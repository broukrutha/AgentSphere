"""MCP manager: real stdio server round-trip plus isolated unit checks."""
import asyncio
import contextlib
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

import core.mcp_client as mcp_client
from core.mcp_client import (
    McpManager,
    McpTool,
    validate_env_name,
    validate_mcp_server_config,
    validate_mcp_url,
)

ECHO_SERVER = str(Path(__file__).parent / "fixtures" / "echo_mcp_server.py")


def echo_config(name="echo"):
    return {"name": name, "transport": "stdio", "command": sys.executable, "args": [ECHO_SERVER], "env_vars": []}


def test_real_stdio_server_lists_and_calls_tools():
    async def scenario():
        manager = McpManager()
        await manager.connect(echo_config())
        try:
            assert manager.status["echo"] == "connected"
            assert manager.server_version("echo") > 0
            tools = {t.qualified_name: t for t in manager.list_tools()}
            assert set(tools) == {"echo__echo", "echo__write_note"}
            assert tools["echo__echo"].read_only is True
            assert tools["echo__write_note"].read_only is False  # unknown => needs approval
            assert await manager.call("echo__echo", {"text": "hello"}) == "hello"
            specs = manager.tool_specs(["echo__echo", "missing__tool"])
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


def test_stdio_only_passes_named_env_vars_and_uses_safe_cwd(monkeypatch):
    monkeypatch.setenv("BRAVE_API_KEY", "brave-secret")
    monkeypatch.setenv("DATABASE_URL", "postgres://do-not-leak")
    captured = {}
    monkeypatch.setattr(mcp_client, "stdio_client", lambda params: captured.setdefault("params", params))
    McpManager()._transport({"name": "b", "transport": "stdio", "command": "npx", "args": ["x"],
                             "env_vars": ["BRAVE_API_KEY", "NOT_SET"]})
    assert captured["params"].env == {"BRAVE_API_KEY": "brave-secret"}
    assert Path(captured["params"].cwd).resolve().is_relative_to(Path(tempfile.gettempdir()).resolve())


def test_real_stdio_subprocess_env_isolation_and_cwd(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgres://super-secret")
    monkeypatch.setenv("CUSTOM_PUBLIC_FLAG", "yes-allowed")
    code = (
        "import json, os\n"
        "from mcp.server.fastmcp import FastMCP\n"
        "s = FastMCP('probe')\n"
        "@s.tool()\n"
        "def inspect_env() -> str:\n"
        "    return json.dumps({'db': os.getenv('DATABASE_URL'), 'flag': os.getenv('CUSTOM_PUBLIC_FLAG'), 'cwd': os.getcwd()})\n"
        "s.run('stdio')\n"
    )

    async def scenario():
        mgr = McpManager()
        await mgr.connect({
            "name": "probe",
            "transport": "stdio",
            "command": sys.executable,
            "args": ["-c", code],
            "env_vars": ["CUSTOM_PUBLIC_FLAG"],
        })
        try:
            text, is_err = await mgr.call_result("probe__inspect_env", {})
            assert is_err is False
            return json.loads(text)
        finally:
            await mgr.disconnect("probe")

    data = asyncio.run(scenario())
    assert data["db"] is None
    assert data["flag"] == "yes-allowed"
    assert Path(data["cwd"]).resolve().is_relative_to(Path(tempfile.gettempdir()).resolve())


def test_http_transport_sends_stripped_bearer_token_from_named_env(monkeypatch):
    monkeypatch.setenv("MY_TOKEN", "  t0k\n")
    captured = {}
    monkeypatch.setattr(
        mcp_client,
        "streamablehttp_client",
        lambda url, headers, **kwargs: captured.update(url=url, headers=headers, kwargs=kwargs),
    )
    McpManager()._transport({"name": "h", "transport": "http", "url": "https://x/mcp", "auth_env": "MY_TOKEN"})
    assert captured["url"] == "https://x/mcp"
    assert captured["headers"] == {"Authorization": "Bearer t0k"}
    assert "timeout" in captured["kwargs"]


@pytest.mark.parametrize("bad", ["", "1BAD", "DATABASE_URL", "GROQ_API_KEY", "GEMINI_API_KEY", "AWS_SECRET_ACCESS_KEY", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "PATH", "HOME", "SHELL"])
def test_validate_env_name_blocks_secrets_and_hijack_vars(bad):
    with pytest.raises(ValueError):
        validate_env_name(bad)


def test_validate_env_name_allowlist_still_blocks_runtime_hijack(monkeypatch):
    monkeypatch.setenv("MCP_ALLOWED_ENV_VARS", "MY_ALLOWED_KEY,LD_PRELOAD")
    assert validate_env_name("MY_ALLOWED_KEY") == "MY_ALLOWED_KEY"
    with pytest.raises(ValueError):
        validate_env_name("OTHER_KEY")
    with pytest.raises(ValueError):
        validate_env_name("LD_PRELOAD")


def test_validate_mcp_url_blocks_ssrf_and_insecure_http(monkeypatch):
    monkeypatch.delenv("MCP_ALLOW_PRIVATE_HTTP", raising=False)
    monkeypatch.delenv("MCP_ALLOW_INSECURE_HTTP", raising=False)
    for bad in (
        "",
        "ftp://example.com/mcp",
        "https://",
        "https://example.com/bad path",
        "http://example.com/mcp",
        "http://localhost:8080/mcp",
        "http://127.0.0.1:8080/mcp",
        "https://10.0.0.1/mcp",
        "https://169.254.169.254/latest/meta-data/",
        "https://[fe80::1]/mcp",
        "https://0.0.0.0/mcp",
        "https://224.0.0.1/mcp",
        "https://metadata.google.internal/computeMetadata/v1/",
    ):
        with pytest.raises(ValueError):
            validate_mcp_url(bad)

    monkeypatch.setenv("MCP_ALLOW_PRIVATE_HTTP", "true")
    assert validate_mcp_url("http://127.0.0.1:8080/mcp") == "http://127.0.0.1:8080/mcp"
    # Metadata/link-local remain blocked even when private hosts are allowed.
    for still_bad in ("http://169.254.169.254/mcp", "https://[fe80::1]/mcp", "https://0.0.0.0/mcp", "https://metadata.google.internal/"):
        with pytest.raises(ValueError):
            validate_mcp_url(still_bad)


def test_validate_mcp_server_config_checks_fields():
    with pytest.raises(ValueError):
        validate_mcp_server_config({"name": "bad__name", "transport": "stdio", "command": "x"})
    with pytest.raises(ValueError):
        validate_mcp_server_config({"name": "s", "transport": "ws", "url": "wss://x"})
    with pytest.raises(ValueError):
        validate_mcp_server_config({"name": "s", "transport": "stdio", "command": "x", "env_vars": ["DATABASE_URL"]})
    with pytest.raises(ValueError):
        validate_mcp_server_config({"name": "s", "transport": "http", "url": "https://x/mcp", "auth_env": "GROQ_API_KEY"})
    validate_mcp_server_config({"name": "ok", "transport": "http", "url": "https://x/mcp", "auth_env": "MY_TOKEN"})


def test_connect_timeout_cancels_task_and_sets_error_status(monkeypatch):
    monkeypatch.setattr(mcp_client, "CONNECT_TIMEOUT", 0.05)
    cancelled = []

    async def hung_run(self, cfg, ready, stop, gen):
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            cancelled.append(gen)
            raise

    monkeypatch.setattr(McpManager, "_run", hung_run)

    async def scenario():
        mgr = McpManager()
        await mgr.connect({"name": "slow", "transport": "stdio", "command": "x", "args": []})
        assert mgr.status["slow"] == "error: connect timeout"
        assert len(cancelled) == 1
        assert "slow" not in mgr._tasks

    asyncio.run(scenario())


def test_concurrent_connect_disconnect_and_stale_generation(monkeypatch):
    mgr = McpManager()
    entered = asyncio.Event()
    release = asyncio.Event()

    async def fake_run(self, cfg, ready, stop, gen):
        entered.set()
        if gen == 1:
            await release.wait()
            # Stale generation must not overwrite newer state.
            if self._generations.get("s") == gen:
                self.status["s"] = "stale"
            ready.set()
            return
        self.status["s"] = "connected"
        self._sessions["s"] = object()
        ready.set()
        await stop.wait()

    monkeypatch.setattr(McpManager, "_run", fake_run)

    async def scenario():
        t1 = asyncio.create_task(mgr.connect({"name": "s", "transport": "stdio", "command": "x", "args": []}))
        await entered.wait()
        t2 = asyncio.create_task(mgr.disconnect("s"))
        release.set()
        await asyncio.gather(t1, t2)
        assert mgr.status.get("s") != "stale"
        assert mgr.list_tools() == []

    asyncio.run(scenario())


def test_pagination_destructive_hint_and_tool_name_cap(monkeypatch):
    pages = [
        SimpleNamespace(
            tools=[
                SimpleNamespace(
                    name="read_ok",
                    description="r",
                    inputSchema={"type": "object"},
                    annotations=SimpleNamespace(readOnlyHint=True, destructiveHint=False),
                ),
                SimpleNamespace(
                    name="nuke",
                    description="d",
                    inputSchema={"type": "object"},
                    annotations=SimpleNamespace(readOnlyHint=True, destructiveHint=True),
                ),
            ],
            nextCursor="page2",
        ),
        SimpleNamespace(
            tools=[
                SimpleNamespace(
                    name="x" * 70,
                    description="too long",
                    inputSchema={"type": "object"},
                    annotations=None,
                ),
                SimpleNamespace(
                    name="page2_tool",
                    description="p2",
                    inputSchema={"type": "object"},
                    annotations=None,
                ),
            ],
            nextCursor=None,
        ),
    ]

    class FakeSession:
        def __init__(self, _r, _w):
            self.idx = 0

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def initialize(self):
            return None

        async def list_tools(self, cursor=None):
            page = pages[0] if cursor is None else pages[1]
            return page

    @contextlib.asynccontextmanager
    async def fake_transport(_cfg):
        yield (None, None)

    monkeypatch.setattr(mcp_client, "ClientSession", FakeSession)
    mgr = McpManager()
    monkeypatch.setattr(mgr, "_transport", fake_transport)

    async def scenario():
        await mgr.connect({"name": "pg", "transport": "stdio", "command": "x", "args": []})
        try:
            tools = {t.qualified_name: t for t in mgr.list_tools()}
            assert set(tools) == {"pg__read_ok", "pg__nuke", "pg__page2_tool"}
            assert tools["pg__read_ok"].read_only is True
            assert tools["pg__nuke"].read_only is False  # destructiveHint overrides readOnlyHint
        finally:
            await mgr.disconnect("pg")

    asyncio.run(scenario())


def test_start_isolates_invalid_server_row():
    async def scenario():
        mgr = McpManager()
        await mgr.start([
            {"name": "bad__name", "transport": "stdio", "command": "x"},
            echo_config("good"),
        ])
        try:
            assert mgr.status["bad__name"].startswith("error:")
            assert mgr.status["good"] == "connected"
        finally:
            await mgr.stop()

    asyncio.run(scenario())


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

    monkeypatch.setattr(mcp_client, "MAX_TOOL_OUTPUT", 50)
    long_ok = SimpleNamespace(content=[SimpleNamespace(text="a" * 100)], isError=False)
    out, is_err = asyncio.run(_manager_with_fake_session(long_ok).call_result("s__t", {}))
    assert is_err is False
    assert out.endswith("\n...[truncated]") and len(out) == 50


def test_call_result_handles_structured_content_non_text_and_missing():
    rich = SimpleNamespace(
        content=[
            SimpleNamespace(text="hello"),
            SimpleNamespace(type="image"),
            SimpleNamespace(type="audio"),
            SimpleNamespace(type="resource"),
        ],
        structuredContent={"k": 1},
        isError=False,
    )
    mgr = _manager_with_fake_session(rich)
    text, is_err = asyncio.run(mgr.call_result("s__t", {}))
    assert is_err is False
    assert text == 'hello\n[image]\n[audio]\n[resource]\n{"k": 1}'
    with pytest.raises(LookupError):
        asyncio.run(mgr.call_result("missing__tool", {}))


def test_openai_spec_description_is_capped_and_copied():
    manager = _manager_with_fake_session(None)
    spec = manager.tool_specs(["s__t"])[0]["function"]
    assert len(spec["description"]) == 1000
    assert spec["description"].endswith("...")
    spec["parameters"]["mutated"] = True
    assert "mutated" not in manager._tools["s__t"].input_schema
    # Disconnected server tools are excluded from specs.
    manager._sessions.clear()
    assert manager.tool_specs(["s__t"]) == []
