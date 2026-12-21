"""Durable, checkpoint-independent agent execution telemetry."""

import json
from typing import Any, Optional

from core.db import get_pool
from core.logs import get_logger

log = get_logger("telemetry")
MAX_ERROR_CHARS = 2000


def agent_type_for(agent_name: str) -> str:
    if agent_name in ("orchestrator", "merger"):
        return agent_name
    return "specialist"


async def record_agent_result(
    *,
    agent_name: str,
    workspace_id: Optional[str],
    thread_id: Optional[str],
    success: bool,
    latency_ms: int = 0,
    tokens: int = 0,
    error: Optional[str] = None,
    model: Optional[str] = None,
    metadata: Optional[dict[str, Any]] = None,
) -> None:
    """Write one event without allowing telemetry failure to fail a graph run."""
    pool = get_pool()
    if pool is None:
        return
    try:
        async with pool.connection() as conn:
            await conn.execute(
                """
                INSERT INTO agent_telemetry
                    (agent_name, agent_type, workspace_id, thread_id, success,
                     latency_ms, tokens, error, model, metadata)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                """,
                (
                    agent_name,
                    agent_type_for(agent_name),
                    workspace_id,
                    thread_id,
                    success,
                    max(0, int(latency_ms or 0)),
                    max(0, int(tokens or 0)),
                    str(error)[:MAX_ERROR_CHARS] if error else None,
                    model,
                    json.dumps(metadata or {}, default=str),
                ),
            )
    except Exception as exc:
        log.warning("Failed to persist telemetry for %s (%s)", agent_name, type(exc).__name__)
