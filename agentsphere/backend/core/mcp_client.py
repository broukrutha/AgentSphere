import asyncio
import os
from dataclasses import dataclass

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamablehttp_client

SEP = "__"  # qualified tool name: <server>__<tool>
CONNECT_TIMEOUT = float(os.getenv("MCP_CONNECT_TIMEOUT", "30"))
TOOL_TIMEOUT = float(os.getenv("MCP_TOOL_TIMEOUT", "60"))
MAX_TOOL_OUTPUT = int(os.getenv("MCP_MAX_TOOL_OUTPUT", "8000"))


@dataclass
class McpTool:
    qualified_name: str
    server: str
    name: str
    description: str
    input_schema: dict
    read_only: bool


class McpManager:
    """One background task per server owns its connection, so servers can be
    added/removed at runtime without anyio cancel-scope errors."""

    def __init__(self):
        self._tasks: dict[str, asyncio.Task] = {}
        self._stops: dict[str, asyncio.Event] = {}
        self._sessions: dict[str, ClientSession] = {}
        self._tools: dict[str, McpTool] = {}
        self.status: dict[str, str] = {}

    async def start(self, servers: list[dict]):
        await asyncio.gather(*(self.connect(s) for s in servers))

    async def stop(self):
        for name in list(self._tasks):
            await self.disconnect(name)

    async def connect(self, cfg: dict):
        name = cfg["name"]
        await self.disconnect(name)
        ready, stop = asyncio.Event(), asyncio.Event()
        self._stops[name] = stop
        self._tasks[name] = asyncio.create_task(self._run(cfg, ready, stop))
        try:
            await asyncio.wait_for(ready.wait(), CONNECT_TIMEOUT)
        except asyncio.TimeoutError:
            self.status[name] = "error: connect timeout"

    async def disconnect(self, name: str):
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
            # process, so HF_TOKEN / DATABASE_URL never leak into MCP servers.
            env = {k: os.environ[k] for k in (cfg.get("env_vars") or []) if k in os.environ}
            params = StdioServerParameters(
                command=cfg["command"], args=cfg.get("args") or [], env=env
            )
            return stdio_client(params)
        headers = {}
        if cfg.get("auth_env") and os.getenv(cfg["auth_env"]):
            headers["Authorization"] = f"Bearer {os.getenv(cfg['auth_env'])}"
        return streamablehttp_client(cfg["url"], headers=headers)

    async def _run(self, cfg: dict, ready: asyncio.Event, stop: asyncio.Event):
        name = cfg["name"]
        try:
            async with self._transport(cfg) as (read, write, *_):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    for t in listed.tools:
                        ann = getattr(t, "annotations", None)
                        q = f"{name}{SEP}{t.name}"
                        self._tools[q] = McpTool(
                            qualified_name=q,
                            server=name,
                            name=t.name,
                            description=t.description or "",
                            input_schema=t.inputSchema or {"type": "object", "properties": {}},
                            # Unknown => treated as WRITE (needs approval). Safe default.
                            read_only=bool(getattr(ann, "readOnlyHint", False)),
                        )
                    self._sessions[name] = session
                    self.status[name] = "connected"
                    ready.set()
                    await stop.wait()
        except Exception as exc:
            self.status[name] = f"error: {exc}"
            print(f"MCP server '{name}' failed: {exc}")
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
                specs.append({
                    "type": "function",
                    "function": {
                        "name": t.qualified_name,
                        "description": t.description[:1000],
                        "parameters": t.input_schema,
                    },
                })
        return specs

    async def call(self, qualified: str, args: dict) -> str:
        tool = self._tools[qualified]
        session = self._sessions[tool.server]
        res = await asyncio.wait_for(session.call_tool(tool.name, args), TOOL_TIMEOUT)
        text = "\n".join(c.text for c in res.content if getattr(c, "text", None))
        if res.isError:
            text = "ERROR: " + text
        return text[:MAX_TOOL_OUTPUT]


_mcp = McpManager()


def get_mcp() -> McpManager:
    return _mcp