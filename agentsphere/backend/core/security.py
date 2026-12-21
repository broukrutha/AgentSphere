"""Input validation and access control shared by the HTTP and WebSocket APIs.

Threat model (see README "Security model"): the backend can spawn processes
(MCP stdio), call arbitrary URLs (MCP http), spend LLM credits and read/write
Postgres. Anything reachable on its port must therefore be authenticated in
any deployment that is not a single developer's laptop, and every
client-controlled string that reaches a filesystem path, an object-store
key, a subprocess or an outbound URL is validated here.
"""

from __future__ import annotations

import asyncio
import hmac
import ipaddress
import re
import uuid
from typing import Annotated, Iterable, Mapping
from urllib.parse import urlsplit

from fastapi import HTTPException, Path, Request, status

from core import config
from core.logs import get_logger

log = get_logger("security")

# ---------------------------------------------------------------------------
# Identifiers
# ---------------------------------------------------------------------------
# Workspace ids double as LangGraph thread ids, telemetry keys and S3 key
# segments, so they are restricted to a URL/path-safe alphabet.
WORKSPACE_ID_PATTERN = r"^[A-Za-z0-9_-]{1,128}$"
_WORKSPACE_ID_RE = re.compile(WORKSPACE_ID_PATTERN)

WorkspaceId = Annotated[
    str,
    Path(pattern=WORKSPACE_ID_PATTERN, max_length=128, description="Workspace / thread id"),
]


def is_valid_workspace_id(value: object) -> bool:
    return isinstance(value, str) and bool(_WORKSPACE_ID_RE.fullmatch(value))


# ---------------------------------------------------------------------------
# Generated file paths (merger output, ZIP export)
# ---------------------------------------------------------------------------
MAX_PATH_LENGTH = 240
MAX_PATH_DEPTH = 16
_WINDOWS_RESERVED = {
    "con",
    "prn",
    "aux",
    "nul",
    *(f"com{i}" for i in range(1, 10)),
    *(f"lpt{i}" for i in range(1, 10)),
}


def safe_relative_path(path: str) -> str:
    """Normalise a generated file path or raise ``ValueError``.

    Rejects anything that could escape an extraction directory (zip-slip):
    absolute paths, drive letters, ``..`` segments, NUL/control characters,
    ``:`` (NTFS alternate data streams) and Windows device names.
    """
    if not isinstance(path, str):
        raise ValueError("Path must be a string.")
    normalized = path.replace("\\", "/").strip()
    if not normalized or normalized.startswith("/"):
        raise ValueError(f"Invalid artifact path: {path!r}")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in normalized) or ":" in normalized:
        raise ValueError(f"Invalid characters in artifact path: {path!r}")
    parts = [part for part in normalized.split("/") if part not in ("", ".")]
    if not parts:
        raise ValueError(f"Invalid artifact path: {path!r}")
    if any(part == ".." for part in parts):
        raise ValueError(f"Artifact path escapes the package root: {path!r}")
    if any(part.split(".")[0].lower() in _WINDOWS_RESERVED for part in parts):
        raise ValueError(f"Reserved file name in artifact path: {path!r}")
    if any(part != part.rstrip(" .") for part in parts):
        raise ValueError(f"Path segments may not end with a dot or space: {path!r}")
    cleaned = "/".join(parts)
    if len(cleaned) > MAX_PATH_LENGTH or len(parts) > MAX_PATH_DEPTH:
        raise ValueError(f"Artifact path is too long: {path!r}")
    return cleaned


# ---------------------------------------------------------------------------
# Authentication (optional shared API key)
# ---------------------------------------------------------------------------
WS_SUBPROTOCOL = "agentsphere"
_WS_TOKEN_PREFIX = "bearer."  # noqa: S105 - a protocol prefix, not a secret


def auth_enabled() -> bool:
    return bool(config.api_key())


def _matches(supplied: str | None) -> bool:
    expected = config.api_key()
    if not expected:
        return True
    if not supplied:
        return False
    return hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))


def _token_from_headers(headers: Mapping[str, str]) -> str | None:
    authorization = headers.get("authorization") or ""
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() == "bearer" and token.strip():
        return token.strip()
    api_key_header = headers.get("x-api-key")
    return api_key_header.strip() if api_key_header else None


async def require_api_key(request: Request) -> None:
    """FastAPI dependency. A no-op unless AGENTSPHERE_API_KEY is set."""
    if not auth_enabled():
        return
    if not _matches(_token_from_headers(request.headers)):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid API key.",
            headers={"WWW-Authenticate": "Bearer"},
        )


def websocket_token(headers: Mapping[str, str], subprotocols: Iterable[str]) -> str | None:
    """Browsers cannot set headers on a WebSocket, so the key may also arrive
    as a ``bearer.<key>`` entry in ``Sec-WebSocket-Protocol``. That keeps it
    out of URLs (and therefore out of proxy/access logs)."""
    token = _token_from_headers(headers)
    if token:
        return token
    for proto in subprotocols:
        if proto.startswith(_WS_TOKEN_PREFIX):
            return proto[len(_WS_TOKEN_PREFIX) :]
    return None


def websocket_authorized(headers: Mapping[str, str], subprotocols: Iterable[str]) -> bool:
    return _matches(websocket_token(headers, subprotocols))


def origin_allowed(origin: str | None) -> bool:
    """CORS does not apply to WebSockets, so without this check any web page
    the user visits could drive their local agents (cross-site WebSocket
    hijacking). Non-browser clients send no Origin and are allowed here; the
    API key (when configured) still applies to them."""
    if not origin:
        return True
    allowed = config.allowed_origins()
    return "*" in allowed or origin.rstrip("/") in {o.rstrip("/") for o in allowed}


# ---------------------------------------------------------------------------
# MCP server configuration
# ---------------------------------------------------------------------------
# No underscores: "__" separates server and tool in qualified tool names.
MCP_SERVER_NAME_PATTERN = r"^[a-z][a-z0-9]{0,39}$"
_SERVER_NAME_RE = re.compile(MCP_SERVER_NAME_PATTERN)
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_COMMAND_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
# Credentials of AgentSphere itself must never be forwarded to a third-party
# MCP process or sent as a bearer token to a user-supplied URL.
_SENSITIVE_ENV_NAMES = {
    "DATABASE_URL",
    "AGENTSPHERE_API_KEY",
    "GROQ_API_KEY",
    "PGPASSWORD",
    "PGPASSFILE",
    "PGUSER",
    "PGHOST",
}
_SENSITIVE_ENV_PREFIXES = ("AWS_", "AGENTSPHERE_", "LANGSMITH_", "LANGCHAIN_", "GROQ_")
MAX_MCP_ARGS = 64
MAX_MCP_ARG_LENGTH = 1024
MAX_MCP_ENV_VARS = 32


def env_var_problem(name: str) -> str | None:
    if not isinstance(name, str) or not _ENV_NAME_RE.fullmatch(name):
        return f"Invalid environment variable name: {name!r}"
    upper = name.upper()
    denied = {n.upper() for n in config.mcp_env_denylist()}
    if upper in _SENSITIVE_ENV_NAMES or upper.startswith(_SENSITIVE_ENV_PREFIXES) or upper in denied:
        return f"Environment variable {name!r} is reserved and cannot be passed to MCP servers."
    allow = config.mcp_env_allowlist()
    if allow and name not in allow:
        return f"Environment variable {name!r} is not in MCP_ENV_ALLOWLIST."
    return None


def _ip_problem(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str | None:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    # Cloud metadata endpoints and link-local ranges are never legitimate MCP hosts.
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return f"address {ip} is link-local, multicast or unspecified"
    if config.mcp_allow_private_network():
        return None
    if ip.is_loopback or ip.is_private or ip.is_reserved or not ip.is_global:
        return (
            f"address {ip} is private/loopback; set MCP_ALLOW_PRIVATE_NETWORK=true "
            "to allow MCP servers on your own network"
        )
    return None


async def _resolve(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, proto=0)
    return sorted({info[4][0] for info in infos})


async def url_problem(url: str | None) -> str | None:
    """SSRF guard for MCP http servers. Resolves the host and checks every
    address. (DNS rebinding between this check and the connection is a
    residual risk; see README.)"""
    if not url or len(url) > 2048:
        return "A URL of at most 2048 characters is required."
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return "Malformed URL."
    if parts.scheme not in ("http", "https"):
        return "Only http:// and https:// MCP URLs are supported."
    if parts.username or parts.password:
        return "Credentials in the URL are not allowed; use the bearer token env var instead."
    host = parts.hostname
    if not host:
        return "URL has no host."
    port = port or (443 if parts.scheme == "https" else 80)
    try:
        addresses = [ipaddress.ip_address(host)]
    except ValueError:
        try:
            addresses = [ipaddress.ip_address(a.split("%")[0]) for a in await _resolve(host, port)]
        except OSError:
            return f"Could not resolve host {host!r}."
    if not addresses:
        return f"Could not resolve host {host!r}."
    for ip in addresses:
        problem = _ip_problem(ip)
        if problem:
            return f"MCP URL rejected: {problem}."
    if parts.scheme == "http" and all(not (ip.is_private or ip.is_loopback) for ip in addresses):
        return "Plain http:// is only allowed for servers on your own network; use https://."
    return None


async def mcp_config_problems(cfg: Mapping[str, object]) -> list[str]:
    """Validate a stored or submitted MCP server row. Empty list = OK."""
    problems: list[str] = []
    transport = cfg.get("transport")
    env_vars = cfg.get("env_vars") or []
    auth_env = cfg.get("auth_env")

    name = cfg.get("name")
    if not isinstance(name, str) or not _SERVER_NAME_RE.fullmatch(name):
        problems.append("name must be 1-40 lowercase letters or digits, starting with a letter.")
    if not isinstance(env_vars, list) or len(env_vars) > MAX_MCP_ENV_VARS:
        problems.append(f"env_vars must be a list of at most {MAX_MCP_ENV_VARS} names.")
        env_vars = []
    for name in env_vars:
        problem = env_var_problem(name)  # type: ignore[arg-type]
        if problem:
            problems.append(problem)
    if auth_env:
        problem = env_var_problem(auth_env)  # type: ignore[arg-type]
        if problem:
            problems.append(problem)

    if transport == "stdio":
        if not config.mcp_allow_stdio():
            problems.append(
                "stdio MCP servers are disabled. They run a local command, so set "
                "MCP_ALLOW_STDIO=true (and AGENTSPHERE_API_KEY) only on a trusted backend."
            )
        command = cfg.get("command")
        if not isinstance(command, str) or not _COMMAND_RE.fullmatch(command):
            problems.append(
                "command must be a bare executable name such as 'npx' (no paths, spaces or shell syntax)."
            )
        else:
            allowed = config.mcp_stdio_allowed_commands()
            if "*" not in allowed and command not in allowed:
                problems.append(
                    f"command {command!r} is not in MCP_STDIO_ALLOWED_COMMANDS ({', '.join(allowed) or 'empty'})."
                )
        args = cfg.get("args") or []
        if (
            not isinstance(args, list)
            or len(args) > MAX_MCP_ARGS
            or any(not isinstance(a, str) or len(a) > MAX_MCP_ARG_LENGTH or "\x00" in a for a in args)
        ):
            problems.append(
                f"args must be at most {MAX_MCP_ARGS} strings of at most {MAX_MCP_ARG_LENGTH} characters."
            )
    elif transport == "http":
        problem = await url_problem(cfg.get("url"))  # type: ignore[arg-type]
        if problem:
            problems.append(problem)
    else:
        problems.append("transport must be 'stdio' or 'http'.")
    return problems


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------
def new_error_id() -> str:
    return uuid.uuid4().hex[:12]


def public_error(exc: BaseException, *, context: str) -> str:
    """Message safe to show a client. Full details go to the server log with
    a short reference id the user can quote."""
    from core.common import AgentExecutionError  # local import: avoid a cycle

    error_id = new_error_id()
    log.error("%s failed (ref %s)", context, error_id, exc_info=exc)
    if config.expose_error_details():
        # Local debugging only: raw provider/driver text may contain internals.
        detail = getattr(exc, "detail", None) or str(exc)
        return f"{detail[:500]} (ref {error_id})"
    if isinstance(exc, AgentExecutionError):
        # These messages are written by us ("GROQ_API_KEY is not set", "rate
        # limit reached") and never embed provider bodies, so they are shown.
        return f"{str(exc)[:500]} (ref {error_id})"
    return f"{context} failed due to an internal error (ref {error_id})."
