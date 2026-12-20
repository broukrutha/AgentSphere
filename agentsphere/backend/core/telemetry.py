"""Durable, checkpoint-independent agent execution telemetry."""
import json
from typing import Any, Optional

_pool = None


def configure(pool) -> None:
    global _pool
    _pool = pool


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
                    error,
                    model,
                    json.dumps(metadata or {}),
                ),
            )
    except Exception as exc:
        print(f"Warning: failed to persist telemetry for {agent_name}: {exc}")
