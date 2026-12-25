import asyncio
import copy
import ipaddress
import json
import logging
import os
import re
import socket
import tempfile
from dataclasses import dataclass
from typing import Optional
from urllib.parse import urlsplit

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamablehttp_client

logger = logging.getLogger(__name__)

SEP = "__"  # qualified tool name: <server>__<tool>
MAX_TOOL_NAME_LEN = 64
_TRUNCATION_MARKER = "\n...[truncated]"
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")

_RUNTIME_HIJACK_PREFIXES = ("LD_", "DYLD_")
_BLOCKED_ENV_PREFIXES = ("AWS_", "LD_", "DYLD_")
_BLOCKED_ENV_EXACT = frozenset({
    "DATABASE_URL",
    "TEST_DATABASE_URL",
    "GROQ_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENAI_API_KEY",
    "HF_TOKEN",
    "GITHUB_TOKEN",
    "PYTHONPATH",
    "PYTHONHOME",
    "NODE_OPTIONS",
    "PATH",
    "HOME",
    "SHELL",
})
_BLOCKED_HOSTNAMES = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
})


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
    except ValueError:
        logger.warning("Invalid float for %s=%r; using %s", name, raw, default)
        return default
    return min(max(val, minimum), maximum)


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw)
    except ValueError:
        logger.warning("Invalid int for %s=%r; using %s", name, raw, default)
        return default
    return min(max(val, minimum), maximum)


def _is_true_env(name: str) -> bool:
    return os.getenv(name, "").strip().lower() in {"1", "true", "yes", "on"}


CONNECT_TIMEOUT = _env_float("MCP_CONNECT_TIMEOUT", 30.0, 0.1, 300.0)
TOOL_TIMEOUT = _env_float("MCP_TOOL_TIMEOUT", 60.0, 0.1, 600.0)
MAX_TOOL_OUTPUT = _env_int("MCP_MAX_TOOL_OUTPUT", 8000, 100, 200_000)


def validate_env_name(name: str) -> str:
    """Validate an environment variable name allowed for MCP forwarding."""
    if not isinstance(name, str) or not name or not _ENV_NAME_RE.match(name):
        raise ValueError(f"Invalid environment variable name: {name!r}.")
    upper = name.upper()
    if upper.startswith(_RUNTIME_HIJACK_PREFIXES):
        raise ValueError(f"Environment variable '{name}' is blocked for security reasons.")
    allow_raw = os.getenv("MCP_ALLOWED_ENV_VARS", "").strip()
    if allow_raw:
        allowlist = {v.strip().upper() for v in allow_raw.split(",") if v.strip()}
        if upper not in allowlist:
            raise ValueError(f"Environment variable '{name}' is not in MCP_ALLOWED_ENV_VARS.")
        return name
    if upper in _BLOCKED_ENV_EXACT or upper.startswith(_BLOCKED_ENV_PREFIXES):
        raise ValueError(f"Environment variable '{name}' is blocked from MCP forwarding.")
    return name


def _is_loopback_host(host: str) -> bool:
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _validate_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address, host: str, allow_private: bool) -> None:
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        raise ValueError(f"MCP URL host '{host}' resolves to blocked address {ip}.")
    if (ip.is_private or ip.is_loopback or ip.is_reserved) and not allow_private:
        raise ValueError(
            f"MCP URL host '{host}' resolves to private/loopback address {ip}; "
            "set MCP_ALLOW_PRIVATE_HTTP=true to allow private hosts."
        )


def _resolve_host_ips(host: str, port: int) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    ips: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        raw_ip = sockaddr[0].split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(raw_ip)
        except ValueError:
            continue
        if ip not in ips:
            ips.append(ip)
    return ips


def validate_mcp_url(url: str) -> str:
    """Validate an HTTP(S) MCP server URL against scheme and SSRF policies."""
    if not isinstance(url, str) or not url.strip():
        raise ValueError("MCP URL must be a non-empty string.")
    if any(ord(ch) < 32 or ch.isspace() for ch in url):
        raise ValueError("MCP URL must not contain whitespace or control characters.")
    parsed = urlsplit(url)
    scheme = (parsed.scheme or "").lower()
    if scheme not in {"http", "https"}:
        raise ValueError(f"MCP URL scheme must be http or https, got {scheme!r}.")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("MCP URL must include a valid hostname.")
    if host in _BLOCKED_HOSTNAMES:
        raise ValueError(f"MCP URL host '{host}' is blocked.")

    allow_private = _is_true_env("MCP_ALLOW_PRIVATE_HTTP")
    allow_insecure = _is_true_env("MCP_ALLOW_INSECURE_HTTP")
    is_loopback = _is_loopback_host(host)

    if scheme != "https":
        if is_loopback:
            if not allow_private and not allow_insecure:
                raise ValueError(
                    "Plain HTTP to localhost requires MCP_ALLOW_PRIVATE_HTTP=true."
                )
        elif not allow_insecure:
            raise ValueError(
                "MCP URL must use https for non-loopback hosts "
                "(set MCP_ALLOW_INSECURE_HTTP=true to override)."
            )

    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None

    if ip_literal is not None:
        _validate_ip(ip_literal, host, allow_private)
    else:
        if is_loopback and not allow_private:
            raise ValueError(
                f"MCP URL host '{host}' targets loopback; "
                "set MCP_ALLOW_PRIVATE_HTTP=true to allow private hosts."
            )
        port = parsed.port or (443 if scheme == "https" else 80)
        try:
            ips = _resolve_host_ips(host, port)
        except socket.gaierror:
            logger.debug("Could not resolve MCP host '%s' during validation", host)
            ips = []
        for ip in ips:
            _validate_ip(ip, host, allow_private)
    return url


def validate_mcp_server_config(cfg: dict) -> None:
    """Validate an MCP server configuration dictionary."""
    if not isinstance(cfg, dict):
        raise ValueError("MCP server config must be a dict.")
    name = cfg.get("name")
    if not isinstance(name, str) or not name.strip() or name != name.strip():
        raise ValueError("MCP server 'name' must be a non-empty string without leading/trailing spaces.")
    if SEP in name:
        raise ValueError(f"MCP server 'name' must not contain '{SEP}'.")
    transport = cfg.get("transport")
    if transport not in ("stdio", "http"):
        raise ValueError(f"Unsupported MCP transport: {transport!r}. Expected 'stdio' or 'http'.")

    env_vars = cfg.get("env_vars")
    if env_vars is not None:
        if not isinstance(env_vars, list) or not all(isinstance(v, str) for v in env_vars):
            raise ValueError("MCP server 'env_vars' must be a list of strings.")
        for var in env_vars:
            validate_env_name(var)

    auth_env = cfg.get("auth_env")
    if auth_env is not None and auth_env != "":
        if not isinstance(auth_env, str):
            raise ValueError("MCP server 'auth_env' must be a string.")
        validate_env_name(auth_env)

    if transport == "stdio":
        command = cfg.get("command")
        if not isinstance(command, str) or not command.strip():
            raise ValueError("Stdio MCP server requires a non-empty 'command'.")
        args = cfg.get("args")
        if args is not None and (not isinstance(args, list) or not all(isinstance(a, str) for a in args)):
            raise ValueError("Stdio MCP server 'args' must be a list of strings.")
    else:
        validate_mcp_url(cfg.get("url", ""))


def _safe_mcp_cwd() -> str:
    workdir = os.path.join(tempfile.gettempdir(), "agentsphere_mcp_workdir")
    os.makedirs(workdir, exist_ok=True)
    return workdir


def _format_exc(exc: BaseException) -> str:
    if isinstance(exc, BaseExceptionGroup):
        parts = [_format_exc(sub) for sub in exc.exceptions]
        msg = "; ".join(p for p in parts if p)
    else:
        msg = str(exc) or type(exc).__name__
    msg = " ".join(msg.split())
    return msg[:300]


def _stream_closed(read_stream) -> bool:
    stats_fn = getattr(read_stream, "statistics", None)
    if not callable(stats_fn):
        return False
    try:
        stats = stats_fn()
        return getattr(stats, "open_send_streams", 1) == 0
    except Exception:
        return False


def _format_block(block) -> Optional[str]:
    text = getattr(block, "text", None)
    if isinstance(text, str):
        return text
    btype = getattr(block, "type", None)
    if btype in {"image", "audio", "resource"}:
        return f"[{btype}]"
    if isinstance(btype, str) and btype:
        return f"[{btype}]"
    return None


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
        self._locks: dict[str, asyncio.Lock] = {}
        self._generations: dict[str, int] = {}
        self._server_versions: dict[str, int] = {}
        self.status: dict[str, str] = {}

    def _lock(self, name: str) -> asyncio.Lock:
        lock = self._locks.get(name)
        if lock is None:
            lock = self._locks[name] = asyncio.Lock()
        return lock

    def _bump_version(self, name: str) -> int:
        nxt = self._server_versions.get(name, 0) + 1
        self._server_versions[name] = nxt
        return nxt

    def server_version(self, name: str) -> int:
        """Monotonic counter incremented on every connect/disconnect of a server."""
        return self._server_versions.get(name, 0)

    async def start(self, servers: list[dict]):
        results = await asyncio.gather(
            *(self.connect(s) for s in servers), return_exceptions=True
        )
        for server, res in zip(servers, results):
            if isinstance(res, Exception):
                name = server.get("name", "<unknown>") if isinstance(server, dict) else "<unknown>"
                logger.warning("Failed to start MCP server '%s': %s", name, _format_exc(res))

    async def stop(self):
        names = list(set(self._tasks) | set(self._sessions) | set(self.status))
        if names:
            await asyncio.gather(*(self.disconnect(name) for name in names), return_exceptions=True)

    async def _cleanup_task(
        self,
        name: str,
        task: Optional[asyncio.Task],
        stop: Optional[asyncio.Event],
        *,
        force_cancel: bool = False,
        wait_seconds: float = 10.0,
    ) -> None:
        if stop is not None:
            stop.set()
        if task is None or task.done():
            return
        if force_cancel:
            task.cancel()
        try:
            await asyncio.wait_for(task, wait_seconds)
        except asyncio.TimeoutError:
            logger.warning("Timed out waiting for MCP server '%s' task to stop", name)
        except asyncio.CancelledError:
            cur = asyncio.current_task()
            if cur is not None and cur.cancelling():
                raise
        except Exception:
            pass

    async def _disconnect_locked(self, name: str) -> None:
        self._generations[name] = self._generations.get(name, 0) + 1
        self._bump_version(name)
        stop = self._stops.pop(name, None)
        task = self._tasks.pop(name, None)
        self._sessions.pop(name, None)
        self._tools = {k: v for k, v in self._tools.items() if v.server != name}
        self.status.pop(name, None)
        try:
            await self._cleanup_task(name, task, stop)
        finally:
            self._sessions.pop(name, None)
            self._tools = {k: v for k, v in self._tools.items() if v.server != name}

    async def connect(self, cfg: dict):
        name = cfg.get("name", "") if isinstance(cfg, dict) else ""
        if not name:
            logger.warning("Ignoring MCP server config without a name.")
            return
        async with self._lock(name):
            await self._disconnect_locked(name)
            try:
                validate_mcp_server_config(cfg)
            except ValueError as exc:
                self.status[name] = f"error: {exc}"
                logger.warning("Rejected invalid MCP server config '%s': %s", name, exc)
                return

            gen = self._generations.get(name, 0) + 1
            self._generations[name] = gen
            self._bump_version(name)
            ready, stop = asyncio.Event(), asyncio.Event()
            task = asyncio.create_task(self._run(cfg, ready, stop, gen), name=f"mcp:{name}:{gen}")
            self._stops[name] = stop
            self._tasks[name] = task
            try:
                await asyncio.wait_for(ready.wait(), CONNECT_TIMEOUT)
            except asyncio.TimeoutError:
                await self._cleanup_task(name, task, stop, force_cancel=True)
                if self._generations.get(name) == gen:
                    self._tasks.pop(name, None)
                    self._stops.pop(name, None)
                    self._sessions.pop(name, None)
                    self._tools = {k: v for k, v in self._tools.items() if v.server != name}
                    self.status[name] = "error: connect timeout"
                    self._bump_version(name)
            except asyncio.CancelledError:
                await self._cleanup_task(name, task, stop, force_cancel=True)
                if self._generations.get(name) == gen:
                    self._tasks.pop(name, None)
                    self._stops.pop(name, None)
                    self._sessions.pop(name, None)
                    self._tools = {k: v for k, v in self._tools.items() if v.server != name}
                    self._bump_version(name)
                raise

    async def disconnect(self, name: str):
        async with self._lock(name):
            await self._disconnect_locked(name)

    def _transport(self, cfg: dict):
        if cfg["transport"] == "stdio":
            # Only explicitly allowlisted env vars are forwarded, so server
            # secrets and runtime-hijack variables never leak into child processes.
            env = {}
            for key in cfg.get("env_vars") or []:
                validate_env_name(key)
                if key in os.environ:
                    env[key] = os.environ[key]
            params = StdioServerParameters(
                command=cfg["command"],
                args=cfg.get("args") or [],
                env=env,
                cwd=_safe_mcp_cwd(),
            )
            return stdio_client(params)
        url = validate_mcp_url(cfg["url"])
        headers = {}
        auth_env = cfg.get("auth_env")
        if auth_env:
            validate_env_name(auth_env)
            token = (os.getenv(auth_env) or "").strip()
            if token:
                headers["Authorization"] = f"Bearer {token}"
            else:
                logger.warning("MCP server '%s' auth_env '%s' is not set or empty.", cfg.get("name"), auth_env)
        return streamablehttp_client(
            url,
            headers=headers,
            timeout=CONNECT_TIMEOUT,
            sse_read_timeout=max(TOOL_TIMEOUT, 60.0),
        )

    async def _run(self, cfg: dict, ready: asyncio.Event, stop: asyncio.Event, gen: int):
        name = cfg["name"]
        try:
            async with self._transport(cfg) as (read, write, *_):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    local_tools: dict[str, McpTool] = {}
                    cursor: Optional[str] = None
                    seen_cursors: set[str] = set()
                    while True:
                        listed = await session.list_tools(cursor=cursor) if cursor else await session.list_tools()
                        for t in listed.tools:
                            ann = getattr(t, "annotations", None)
                            read_only = bool(getattr(ann, "readOnlyHint", False)) and not bool(
                                getattr(ann, "destructiveHint", False)
                            )
                            q = f"{name}{SEP}{t.name}"
                            if len(q) > MAX_TOOL_NAME_LEN:
                                logger.warning(
                                    "Skipping MCP tool '%s': qualified name exceeds %d chars.",
                                    q, MAX_TOOL_NAME_LEN,
                                )
                                continue
                            if not _TOOL_NAME_RE.match(t.name):
                                logger.warning("Skipping MCP tool '%s' on '%s': invalid characters.", t.name, name)
                                continue
                            schema = copy.deepcopy(t.inputSchema) if t.inputSchema else {"type": "object", "properties": {}}
                            local_tools[q] = McpTool(
                                qualified_name=q,
                                server=name,
                                name=t.name,
                                description=t.description or "",
                                input_schema=schema,
                                # Unknown => treated as WRITE (needs approval). Safe default.
                                read_only=read_only,
                            )
                        next_cursor = getattr(listed, "nextCursor", None)
                        if not next_cursor or next_cursor in seen_cursors:
                            break
                        seen_cursors.add(next_cursor)
                        cursor = next_cursor

                    if self._generations.get(name) != gen:
                        return
                    self._tools = {
                        **{k: v for k, v in self._tools.items() if v.server != name},
                        **local_tools,
                    }
                    self._sessions[name] = session
                    self.status[name] = "connected"
                    ready.set()

                    while not stop.is_set():
                        if _stream_closed(read):
                            if self._generations.get(name) == gen:
                                self.status[name] = "error: connection closed"
                                logger.warning("MCP server '%s' connection closed unexpectedly.", name)
                            break
                        try:
                            await asyncio.wait_for(stop.wait(), timeout=1.0)
                        except asyncio.TimeoutError:
                            continue
        except BaseException as exc:
            if isinstance(exc, asyncio.CancelledError):
                raise
            if self._generations.get(name) == gen:
                msg = _format_exc(exc)
                self.status[name] = f"error: {msg}"
                logger.warning("MCP server '%s' failed: %s", name, msg)
        finally:
            ready.set()
            if self._generations.get(name) == gen:
                self._sessions.pop(name, None)
                self._tools = {k: v for k, v in self._tools.items() if v.server != name}
                self._tasks.pop(name, None)
                self._stops.pop(name, None)
                if self.status.get(name) == "connected":
                    self.status[name] = "disconnected"
                self._bump_version(name)

    # ---- used by agents / API ----
    def get(self, qualified: str) -> McpTool | None:
        return self._tools.get(qualified)

    def list_tools(self) -> list[McpTool]:
        return list(self._tools.values())

    def tool_specs(self, names: list[str]) -> list[dict]:
        specs = []
        for n in names:
            t = self._tools.get(n)
            if t and t.server in self._sessions:
                desc = t.description or ""
                if len(desc) > 1000:
                    desc = desc[:997] + "..."
                specs.append({
                    "type": "function",
                    "function": {
                        "name": t.qualified_name,
                        "description": desc,
                        "parameters": copy.deepcopy(t.input_schema),
                    },
                })
        return specs

    async def call_result(self, qualified: str, args: dict) -> tuple[str, bool]:
        tool = self._tools.get(qualified)
        if tool is None:
            raise LookupError(f"MCP tool '{qualified}' is not available.")
        session = self._sessions.get(tool.server)
        if session is None:
            raise LookupError(f"MCP server '{tool.server}' is not connected.")
        res = await asyncio.wait_for(session.call_tool(tool.name, args), TOOL_TIMEOUT)
        parts: list[str] = []
        for block in getattr(res, "content", None) or []:
            rendered = _format_block(block)
            if rendered is not None:
                parts.append(rendered)
        structured = getattr(res, "structuredContent", None)
        if structured is not None:
            rendered_structured = json.dumps(structured, default=str)
            is_fastmcp_echo = (
                len(parts) == 1
                and (
                    parts[0] == rendered_structured
                    or (
                        isinstance(structured, dict)
                        and list(structured.keys()) == ["result"]
                        and str(structured["result"]) == parts[0]
                    )
                )
            )
            if not is_fastmcp_echo:
                parts.append(rendered_structured)
        text = "\n".join(parts)
        if len(text) > MAX_TOOL_OUTPUT:
            if MAX_TOOL_OUTPUT > len(_TRUNCATION_MARKER):
                text = text[: MAX_TOOL_OUTPUT - len(_TRUNCATION_MARKER)] + _TRUNCATION_MARKER
            else:
                text = text[:MAX_TOOL_OUTPUT]
        return text, bool(getattr(res, "isError", False))

    async def call(self, qualified: str, args: dict) -> str:
        text, is_error = await self.call_result(qualified, args)
        if is_error and not text.startswith("ERROR: "):
            return "ERROR: " + text
        return text


_mcp = McpManager()


def get_mcp() -> McpManager:
    return _mcp