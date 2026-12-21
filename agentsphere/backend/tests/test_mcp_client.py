from types import SimpleNamespace

from core import mcp_client
from core.mcp_client import McpTool, get_mcp, result_text, tool_is_read_only


def _tool(**annotations):
    return SimpleNamespace(annotations=SimpleNamespace(**annotations) if annotations else None)


def test_read_only_hint_in_both_sdk_spellings():
    assert tool_is_read_only(_tool(read_only_hint=True))  # MCP SDK 2.x
    assert tool_is_read_only(_tool(readOnlyHint=True))  # MCP SDK 1.x
    assert not tool_is_read_only(_tool(read_only_hint=False))
    assert not tool_is_read_only(_tool())


def test_all_tools_can_require_approval(monkeypatch):
    monkeypatch.setenv("MCP_REQUIRE_APPROVAL_FOR_ALL_TOOLS", "true")
    assert not tool_is_read_only(_tool(read_only_hint=True))


def test_result_text_marks_errors_and_truncates(monkeypatch):
    monkeypatch.setattr(mcp_client, "MAX_TOOL_OUTPUT", 12)
    ok = SimpleNamespace(
        content=[SimpleNamespace(text="hello"), SimpleNamespace(text="world")], is_error=False
    )
    assert result_text(ok) == "hello\nworld"
    bad = SimpleNamespace(content=[SimpleNamespace(text="nope")], isError=True)
    assert result_text(bad) == "ERROR: nope"
    long = SimpleNamespace(content=[SimpleNamespace(text="x" * 100)])
    assert len(result_text(long)) == 12


async def test_connect_refuses_blocked_configs_without_spawning():
    mcp = get_mcp()
    await mcp.connect({"name": "shell", "transport": "stdio", "command": "bash", "args": ["-c", "id"]})
    assert mcp.status["shell"].startswith("blocked:")
    assert "shell" not in mcp._tasks


def test_openai_specs_only_for_known_tools():
    mcp = get_mcp()
    mcp._tools["docs__search"] = McpTool(
        qualified_name="docs__search",
        server="docs",
        name="search",
        description="Search docs",
        input_schema={"type": "object", "properties": {"q": {"type": "string"}}},
        read_only=True,
    )
    specs = mcp.openai_specs(["docs__search", "docs__missing"])
    assert [s["function"]["name"] for s in specs] == ["docs__search"]
