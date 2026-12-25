"""Durable, checkpoint-independent agent execution telemetry."""
import json
import logging
from typing import Any, Optional

logger = logging.getLogger(__name__)
MAX_ERROR_CHARS = 4096

_pool = None


def configure(pool) -> None:
    global _pool
    _pool = pool


def _strip_nul(value: Any) -> Any:
    if isinstance(value, str):
        return value.replace("\x00", "")
    if isinstance(value, dict):
        return {_strip_nul(k) if isinstance(k, str) else k: _strip_nul(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_strip_nul(v) for v in value]
    if isinstance(value, tuple):
        return [_strip_nul(v) for v in value]
    return value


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
    if _pool is None:
        return
    clean_error = str(error).replace("\x00", "")[:MAX_ERROR_CHARS] if error is not None else None
    clean_meta = _strip_nul(metadata or {})
    try:
        async with _pool.connection() as conn:
            await conn.execute(
                """
                INSERT INTO agent_telemetry
                    (agent_name, agent_type, workspace_id, thread_id, success,
                     latency_ms, tokens, error, model, metadata)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                """,
                (
                    agent_name,
                    "orchestrator" if agent_name == "orchestrator" else
                    "merger" if agent_name == "merger" else "specialist",
                    workspace_id,
                    thread_id,
                    success,
                    max(0, int(latency_ms or 0)),
                    max(0, int(tokens or 0)),
                    clean_error,
                    model,
                    json.dumps(clean_meta, default=str),
                ),
            )
    except Exception as exc:
        logger.warning("Failed to persist telemetry for %s: %s", agent_name, exc)
