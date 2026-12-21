import asyncio
import json
import os
from contextvars import ContextVar
from typing import Any

from psycopg_pool import AsyncConnectionPool

from core.common import DEFAULT_FAST_MODEL, DEFAULT_STRONG_MODEL
from core.db import get_pool
from core.logs import get_logger
from core.mcp_client import get_mcp

log = get_logger("registry")

_agent_config: ContextVar[dict[str, Any] | None] = ContextVar("agent_config", default=None)
_background_tasks: set[asyncio.Task] = set()

# Agents that get DEFAULT_STRONG_MODEL; the rest get DEFAULT_FAST_MODEL.
STRONG_AGENTS = ["coder", "strategist", "designer_architect"]


async def _migrate_to_groq(pool: AsyncConnectionPool) -> None:
    """Idempotent: any registry row whose model is not a 'groq:' model (Qwen,
    Ollama, Hugging Face, xAI, empty...) is rewritten to the Groq default.
    Rows already on Groq are left alone, so your own Groq choices survive."""
    try:
        async with pool.connection() as conn:
            await conn.execute(
                """
                UPDATE agent_registry
                SET model = CASE WHEN id = ANY(%s) THEN %s ELSE %s END,
                    updated_at = NOW()
                WHERE model IS NULL OR model NOT LIKE 'groq:%%'
                """,
                (STRONG_AGENTS, DEFAULT_STRONG_MODEL, DEFAULT_FAST_MODEL),
            )
    except Exception as exc:  # never block startup over a cosmetic migration
        log.warning("Groq model migration skipped (%s)", type(exc).__name__)


def configure_registry(pool: AsyncConnectionPool) -> None:
    if os.getenv("MIGRATE_LEGACY_MODELS", "true").lower() != "false":
        try:
            task = asyncio.get_running_loop().create_task(_migrate_to_groq(pool))
            _background_tasks.add(task)
            task.add_done_callback(_background_tasks.discard)
        except RuntimeError:
            pass  # no running loop; common.resolve_model still coerces to Groq


def set_agent_config(config: dict[str, Any]):
    return _agent_config.set(config)


def reset_agent_config(token) -> None:
    _agent_config.reset(token)


def current_agent_config(defaults: dict[str, Any]) -> dict[str, Any]:
    return {**defaults, **(_agent_config.get() or {})}


def parse_tools(value: Any) -> list[str]:
    """`tools` is JSONB, but rows written by older code may hold a JSON string."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return []
    if not isinstance(value, list):
        return []
    return [str(t) for t in value]


async def load_agent_config(agent_id: str) -> dict[str, Any] | None:
    pool = get_pool()
    if pool is None:
        return None

    async with pool.connection() as conn:
        cur = await conn.execute(
            """
            SELECT id, system_prompt, model, temperature, tools
            FROM agent_registry
            WHERE id = %s AND enabled = TRUE
            """,
            (agent_id,),
        )
        row = await cur.fetchone()
        return dict(row) if row else None


async def load_enabled_agent_ids() -> list[str] | None:
    """Ids of enabled agents, or None when the registry can't be read
    (the orchestrator then falls back to every known agent)."""
    pool = get_pool()
    if pool is None:
        return None
    try:
        async with pool.connection() as conn:
            cur = await conn.execute("SELECT id FROM agent_registry WHERE enabled = TRUE")
            rows = await cur.fetchall()
        ids = [r["id"] for r in rows]
        return ids or None
    except Exception as exc:
        log.warning("Could not load enabled agents (%s)", type(exc).__name__)
        return None


async def load_all_agent_tools() -> dict[str, list[str]]:
    """agent id -> assigned MCP tool names that are currently connected.
    Used by the orchestrator so it only routes tool-needing work to agents
    that really have live tools."""
    pool = get_pool()
    if pool is None:
        return {}
    try:
        async with pool.connection() as conn:
            cur = await conn.execute("SELECT id, tools FROM agent_registry WHERE enabled = TRUE")
            rows = await cur.fetchall()
    except Exception as exc:
        log.warning("Could not load agent tools (%s)", type(exc).__name__)
        return {}

    mcp = get_mcp()
    out: dict[str, list[str]] = {}
    for row in rows:
        connected = [t for t in parse_tools(row.get("tools")) if mcp.get(t) is not None]
        if connected:
            out[row["id"]] = connected
    return out
