"""Tiny MCP server used by the tests (run over stdio)."""
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

server = FastMCP("echo")


@server.tool(annotations=ToolAnnotations(readOnlyHint=True))
def echo(text: str) -> str:
    """Return the text unchanged."""
    return text


@server.tool()
def write_note(note: str) -> str:
    """Pretend to write a note (no annotation, so it needs approval)."""
    return f"saved: {note}"


if __name__ == "__main__":
    server.run("stdio")
