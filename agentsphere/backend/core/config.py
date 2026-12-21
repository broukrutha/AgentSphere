"""Central, typed access to environment configuration.

Values are read from the environment on every call (no import-time caching),
so tests can use ``monkeypatch.setenv`` and an operator can see in one place
which knobs exist. Every variable is documented in ``backend/.env.example``
and in the README.
"""

from __future__ import annotations

import os

from dotenv import load_dotenv

# Tests set AGENTSPHERE_NO_DOTENV=1 so a developer's backend/.env (API keys,
# auth settings) can never change test behaviour or reach a test run.
if os.getenv("AGENTSPHERE_NO_DOTENV", "").strip().lower() not in {"1", "true", "yes"}:
    load_dotenv()

_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off"}


def env_str(name: str, default: str = "") -> str:
    value = os.getenv(name)
    return default if value is None else value.strip()


def env_bool(name: str, default: bool = False) -> bool:
    value = (os.getenv(name) or "").strip().lower()
    if value in _TRUE:
        return True
    if value in _FALSE:
        return False
    return default


def env_int(name: str, default: int, *, minimum: int | None = None) -> int:
    raw = (os.getenv(name) or "").strip()
    try:
        value = int(raw) if raw else default
    except ValueError:
        value = default
    if minimum is not None and value < minimum:
        value = minimum
    return value


def env_float(name: str, default: float) -> float:
    raw = (os.getenv(name) or "").strip()
    try:
        return float(raw) if raw else default
    except ValueError:
        return default


def env_list(name: str, default: str = "") -> list[str]:
    raw = os.getenv(name)
    if raw is None:
        raw = default
    return [item.strip() for item in raw.split(",") if item.strip()]


# ---------------------------------------------------------------------------
# HTTP / security
# ---------------------------------------------------------------------------
def allowed_origins() -> list[str]:
    return env_list("ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000")


def api_key() -> str:
    """Shared secret that gates every API and WebSocket call when set."""
    return env_str("AGENTSPHERE_API_KEY")


def max_request_bytes() -> int:
    return env_int("MAX_REQUEST_BYTES", 25 * 1024 * 1024, minimum=1024)


def max_prompt_chars() -> int:
    return env_int("MAX_PROMPT_CHARS", 20_000, minimum=1)


def max_file_context_chars() -> int:
    return env_int("MAX_FILE_CONTEXT_CHARS", 400_000, minimum=0)


def expose_error_details() -> bool:
    """Return raw exception text to clients. Off by default; only for local debugging."""
    return env_bool("EXPOSE_ERROR_DETAILS", False)


# ---------------------------------------------------------------------------
# Graph execution
# ---------------------------------------------------------------------------
def hitl_nodes() -> list[str]:
    """Specialists that pause for a human decision before they run."""
    return env_list("HITL_NODES", "coder,data_analyst")


def graph_recursion_limit() -> int:
    # Each specialist costs two supersteps (router + node). The old default of
    # 20 aborted any plan with more than eight sequential steps.
    return env_int("GRAPH_RECURSION_LIMIT", 100, minimum=10)


def node_timeout_seconds() -> float:
    return env_float("NODE_TIMEOUT_SECONDS", 600.0)


# ---------------------------------------------------------------------------
# MCP
# ---------------------------------------------------------------------------
def mcp_allow_stdio() -> bool:
    """stdio servers spawn a local process: arbitrary code execution by design."""
    return env_bool("MCP_ALLOW_STDIO", False)


def mcp_stdio_allowed_commands() -> list[str]:
    return env_list("MCP_STDIO_ALLOWED_COMMANDS", "npx,uvx")


def mcp_allow_private_network() -> bool:
    return env_bool("MCP_ALLOW_PRIVATE_NETWORK", False)


def mcp_env_allowlist() -> list[str]:
    return env_list("MCP_ENV_ALLOWLIST", "")


def mcp_env_denylist() -> list[str]:
    return env_list("MCP_ENV_DENYLIST", "")


def mcp_require_approval_for_all_tools() -> bool:
    """Ignore servers' self-declared readOnlyHint and approve every call."""
    return env_bool("MCP_REQUIRE_APPROVAL_FOR_ALL_TOOLS", False)


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------
def export_max_file_bytes() -> int:
    return env_int("EXPORT_MAX_FILE_BYTES", 5_000_000, minimum=1)


def export_max_total_bytes() -> int:
    return env_int("EXPORT_MAX_TOTAL_BYTES", 20_000_000, minimum=1)


def s3_bucket() -> str:
    return env_str("AWS_S3_BUCKET")


def s3_prefix() -> str:
    return env_str("AWS_S3_PREFIX", "agentsphere/exports").strip("/")
