"""MCP (Model Context Protocol) client manager.

One background task per server owns its connection, so servers can be added
or removed at runtime without anyio cancel-scope errors.

Supports both MCP Python SDK 1.x and 2.x (2.x renamed the streamable HTTP
client and switched model fields to snake_case).
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from typing import Any

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from core import config
from core.config import env_float, env_int
from core.logs import get_logger
from core.security import mcp_config_problems

try:  # MCP SDK >= 2.0
    from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

    def _http_transport(url: str, headers: dict[str, str]):
        return streamable_http_client(url, http_client=create_mcp_http_client(headers=headers))

except ImportError:  # MCP SDK 1.x
    from mcp.client.streamable_http import streamablehttp_client  # type: ignore[attr-defined]

    def _http_transport(url: str, headers: dict[str, str]):
        return streamablehttp_client(url, headers=headers)


log = get_logger("mcp")

SEP = "__"  # qualified tool name: <server>__<tool>
CONNECT_TIMEOUT = env_float("MCP_CONNECT_TIMEOUT", 30.0)
TOOL_TIMEOUT = env_float("MCP_TOOL_TIMEOUT", 60.0)
MAX_TOOL_OUTPUT = env_int("MCP_MAX_TOOL_OUTPUT", 8000, minimum=100)
MAX_STATUS_CHARS = 300


def _field(obj: Any, *names: str, default: Any = None) -> Any:
    """Read the first present attribute (SDK 2.x snake_case, 1.x camelCase)."""
    for name in names:
        value = getattr(obj, name, None)
        if value is not None:
            return value
    return default


def tool_is_read_only(tool: Any) -> bool:
    """A tool only skips human approval if its server says it is read-only.
    Unknown => treated as a write (needs approval). Operators who do not trust
    their servers' hints can force approval for everything."""
    if config.mcp_require_approval_for_all_tools():
        return False
    annotations = getattr(tool, "annotations", None)
    return bool(_field(annotations, "read_only_hint", "readOnlyHint", default=False))


def result_text(result: Any) -> str:
    text = "\n".join(c.text for c in (getattr(result, "content", None) or []) if getattr(c, "text", None))
    if _field(result, "is_error", "isError", default=False):
        text = "ERROR: " + text
    return text[:MAX_TOOL_OUTPUT]


@dataclass
class McpTool:
    qualified_name: str
    server: str
    name: str
    description: str
    input_schema: dict
    read_only: bool


class McpManager:
    def __init__(self) -> None:
        self._tasks: dict[str, asyncio.Task] = {}
        self._stops: dict[str, asyncio.Event] = {}
        self._sessions: dict[str, ClientSession] = {}
        self._tools: dict[str, McpTool] = {}
        self.status: dict[str, str] = {}

    async def start(self, servers: list[dict]) -> None:
        await asyncio.gather(*(self.connect(s) for s in servers))

    async def stop(self) -> None:
        for name in list(self._tasks):
            await self.disconnect(name)

    async def connect(self, cfg: dict) -> None:
        name = cfg["name"]
        await self.disconnect(name)
        # Re-validate on every connect, including rows stored before the
        # current policy existed (e.g. stdio servers after MCP_ALLOW_STDIO
        # was turned off).
        problems = await mcp_config_problems(cfg)
        if problems:
            self.status[name] = f"blocked: {problems[0]}"[:MAX_STATUS_CHARS]
            log.warning("MCP server %s not connected: %s", name, "; ".join(problems))
            return
        ready, stop = asyncio.Event(), asyncio.Event()
        self._stops[name] = stop
        self._tasks[name] = asyncio.create_task(self._run(cfg, ready, stop))
        try:
            await asyncio.wait_for(ready.wait(), CONNECT_TIMEOUT)
        except TimeoutError:
            self.status[name] = "error: connect timeout"

    async def disconnect(self, name: str) -> None:
        stop = self._stops.pop(name, None)
        if stop:
            stop.set()
        task = self._tasks.pop(name, None)
        if task:
            try:
                await asyncio.wait_for(task, 10)
            except Exception:
                task.cancel()
        self._sessions.pop(name, None)
        self._tools = {k: v for k, v in self._tools.items() if v.server != name}
        self.status.pop(name, None)

    def _transport(self, cfg: dict):
        if cfg["transport"] == "stdio":
            # Only the env vars named on the server are passed to the child
            # process (plus the SDK's minimal defaults such as PATH/HOME), so
            # DATABASE_URL / API keys never leak into MCP servers.
            env = {k: os.environ[k] for k in (cfg.get("env_vars") or []) if k in os.environ}
            params = StdioServerParameters(command=cfg["command"], args=list(cfg.get("args") or []), env=env)
            return stdio_client(params)
        headers: dict[str, str] = {}
        token = os.getenv(cfg["auth_env"]) if cfg.get("auth_env") else None
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return _http_transport(cfg["url"], headers)

    async def _run(self, cfg: dict, ready: asyncio.Event, stop: asyncio.Event) -> None:
        name = cfg["name"]
        try:
            async with self._transport(cfg) as streams:
                read, write = streams[0], streams[1]
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    for t in listed.tools:
                        q = f"{name}{SEP}{t.name}"
                        self._tools[q] = McpTool(
                            qualified_name=q,
                            server=name,
                            name=t.name,
                            description=t.description or "",
                            input_schema=_field(t, "input_schema", "inputSchema")
                            or {"type": "object", "properties": {}},
                            read_only=tool_is_read_only(t),
                        )
                    self._sessions[name] = session
                    self.status[name] = "connected"
                    ready.set()
                    await stop.wait()
        except Exception as exc:
            self.status[name] = f"error: {type(exc).__name__}: {exc}"[:MAX_STATUS_CHARS]
            log.warning("MCP server %s failed: %s", name, type(exc).__name__)
        finally:
            ready.set()

    # ---- used by agents / API ----
    def get(self, qualified: str) -> McpTool | None:
        return self._tools.get(qualified)

    def list_tools(self) -> list[McpTool]:
        return list(self._tools.values())

    def openai_specs(self, names: list[str]) -> list[dict]:
        specs = []
        for n in names:
            t = self._tools.get(n)
            if t:
                specs.append(
                    {
                        "type": "function",
                        "function": {
                            "name": t.qualified_name,
                            "description": t.description[:1000],
                            "parameters": t.input_schema,
                        },
                    }
                )
        return specs

    async def call(self, qualified: str, args: dict) -> str:
        tool = self._tools[qualified]
        session = self._sessions[tool.server]
        res = await asyncio.wait_for(session.call_tool(tool.name, args), TOOL_TIMEOUT)
        return result_text(res)


_mcp = McpManager()


def get_mcp() -> McpManager:
    return _mcp
