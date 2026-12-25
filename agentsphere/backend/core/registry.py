import json
import logging
from contextvars import ContextVar
from typing import Any, Optional

from psycopg_pool import AsyncConnectionPool

from core.mcp_client import get_mcp

logger = logging.getLogger(__name__)

_pool: AsyncConnectionPool | None = None
_agent_config: ContextVar[dict[str, Any] | None] = ContextVar(
    "agent_config", default=None
)


def configure_registry(pool: AsyncConnectionPool | None) -> None:
    global _pool
    _pool = pool


def is_registry_configured() -> bool:
    return _pool is not None


def set_agent_config(config: dict[str, Any]):
    return _agent_config.set(config)


def reset_agent_config(token) -> None:
    _agent_config.reset(token)


def current_agent_config(defaults: dict[str, Any]) -> dict[str, Any]:
    return {**defaults, **(_agent_config.get() or {})}


def _parse_connected_tools(raw_tools: Any, mcp) -> list[str]:
    tools = raw_tools if raw_tools is not None else []
    if isinstance(tools, str):
        try:
            tools = json.loads(tools)
        except json.JSONDecodeError:
            tools = []
    if not isinstance(tools, list):
        return []
    return [str(t) for t in tools if mcp.get(str(t)) is not None]


async def load_agent_config(agent_id: str) -> dict[str, Any] | None:
    if _pool is None:
        return None
    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT id, system_prompt, model, temperature, tools
                    FROM agent_registry
                    WHERE id = %s AND enabled = TRUE
                    """,
                    (agent_id,),
                )
                row = await cur.fetchone()
                return dict(row) if row else None
    except Exception as exc:
        logger.warning("Could not load config for agent '%s': %s", agent_id, exc)
        return None


async def load_agent_state(agent_id: str) -> tuple[dict[str, Any] | None, bool]:
    """Return (config, explicitly_disabled) for an agent.

    `explicitly_disabled` is True only when the registry pool is configured,
    the query succeeded, the row exists, and `enabled` is False.
    """
    if _pool is None:
        return None, False
    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT id, system_prompt, model, temperature, tools, enabled
                    FROM agent_registry
                    WHERE id = %s
                    """,
                    (agent_id,),
                )
                row = await cur.fetchone()
                if not row:
                    return None, False
                data = dict(row)
                if not data.pop("enabled", True):
                    return None, True
                return data, False
    except Exception as exc:
        logger.warning("Could not load state for agent '%s': %s", agent_id, exc)
        return None, False


async def load_enabled_agent_ids() -> list[str] | None:
    """Ids of enabled agents (including [] if all disabled), or None when the
    registry is unconfigured or can't be read."""
    if _pool is None:
        return None
    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute("SELECT id FROM agent_registry WHERE enabled = TRUE")
                rows = await cur.fetchall()
        return [r["id"] for r in rows]
    except Exception as exc:
        logger.warning("Could not load enabled agents: %s", exc)
        return None


async def load_all_agent_tools() -> dict[str, list[str]]:
    """agent id -> assigned MCP tool names that are currently connected.
    Used by the orchestrator so it only routes tool-needing work to agents
    that really have live tools."""
    if _pool is None:
        return {}
    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, tools FROM agent_registry WHERE enabled = TRUE"
                )
                rows = await cur.fetchall()
    except Exception as exc:
        logger.warning("Could not load agent tools: %s", exc)
        return {}

    mcp = get_mcp()
    out: dict[str, list[str]] = {}
    for row in rows:
        agent_id = row["id"]
        if agent_id == "memory_archivist":
            continue
        connected = _parse_connected_tools(row.get("tools"), mcp)
        if connected:
            out[agent_id] = connected
    return out


async def load_registry_snapshot() -> tuple[Optional[list[str]], dict[str, list[str]]]:
    """Return (enabled_agent_ids, connected_tools_by_agent) in a single DB query."""
    if _pool is None:
        return None, {}
    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, tools FROM agent_registry WHERE enabled = TRUE"
                )
                rows = await cur.fetchall()
    except Exception as exc:
        logger.warning("Could not load registry snapshot: %s", exc)
        return None, {}

    mcp = get_mcp()
    enabled_ids: list[str] = []
    tools_by_agent: dict[str, list[str]] = {}
    for row in rows:
        agent_id = row["id"]
        enabled_ids.append(agent_id)
        if agent_id == "memory_archivist":
            continue
        connected = _parse_connected_tools(row.get("tools"), mcp)
        if connected:
            tools_by_agent[agent_id] = connected
    return enabled_ids, tools_by_agent