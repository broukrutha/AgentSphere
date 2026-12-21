"""Workspace (LangGraph thread) management endpoints."""

from uuid import uuid4

import psycopg
from fastapi import APIRouter, Depends, HTTPException
from psycopg import sql
from pydantic import BaseModel, Field

from api.deps import db_pool
from api.deps import graph as get_graph
from core.logs import get_logger
from core.run_events import rehydrate_payload
from core.security import WorkspaceId, public_error

router = APIRouter(tags=["workspaces"])
log = get_logger("api.workspaces")

# Per-workspace data in the order it must be deleted / copied.
_CHECKPOINT_TABLES = ("checkpoint_writes", "checkpoint_blobs", "checkpoints")


class WorkspaceName(BaseModel):
    name: str = Field(min_length=1, max_length=80)


@router.put("/workspace/{workspace_id}/name")
async def set_workspace_name(workspace_id: WorkspaceId, payload: WorkspaceName, pool=Depends(db_pool)):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name cannot be empty.")
    async with pool.connection() as conn:
        cur = await conn.execute(
            """
            INSERT INTO workspace_meta (workspace_id, name)
            VALUES (%s, %s)
            ON CONFLICT (workspace_id)
            DO UPDATE SET name = EXCLUDED.name, updated_at = NOW()
            RETURNING workspace_id, name
            """,
            (workspace_id, name),
        )
        row = await cur.fetchone()
    return dict(row)


@router.get("/workspace/{workspace_id}/name")
async def get_workspace_name(workspace_id: WorkspaceId, pool=Depends(db_pool)):
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT name FROM workspace_meta WHERE workspace_id = %s", (workspace_id,))
        row = await cur.fetchone()
    return {"workspace_id": workspace_id, "name": row["name"] if row else None}


_LIST_WORKSPACES = """
SELECT COALESCE(cp.thread_id, m.workspace_id) AS thread_id,
       m.name AS name,
       COALESCE(cp.created_at, m.created_at) AS created_at,
       COALESCE(cp.tokens, 0) AS tokens,
       COALESCE(cp.completed, FALSE) AS completed,
       COALESCE(cp.status, 'in_progress') AS status
FROM (
    SELECT latest.thread_id,
           MIN((c.checkpoint->>'ts')::timestamptz) AS created_at,
           COALESCE((latest.checkpoint->'channel_values'->>'total_tokens')::bigint, 0) AS tokens,
           (latest.checkpoint->'channel_values'->>'final_artifact') IS NOT NULL
               AND latest.checkpoint->'channel_values'->>'final_artifact' <> '' AS completed,
           CASE WHEN latest.checkpoint->'channel_values'->>'final_artifact' IS NOT NULL
                      AND latest.checkpoint->'channel_values'->>'final_artifact' <> ''
                THEN 'completed' ELSE 'in_progress' END AS status
    FROM (SELECT DISTINCT thread_id FROM checkpoints) sessions
    JOIN LATERAL (
        SELECT thread_id, checkpoint
        FROM checkpoints
        WHERE thread_id = sessions.thread_id AND checkpoint_ns = ''
        ORDER BY checkpoint_id DESC
        LIMIT 1
    ) latest ON TRUE
    JOIN checkpoints c ON c.thread_id = latest.thread_id
    GROUP BY latest.thread_id, latest.checkpoint
) cp
FULL OUTER JOIN workspace_meta m ON m.workspace_id = cp.thread_id
ORDER BY created_at DESC NULLS LAST
"""


@router.get("/workspaces")
async def list_workspaces(pool=Depends(db_pool)):
    """List the sessions persisted by LangGraph's Postgres checkpointer."""
    async with pool.connection() as conn:
        cur = await conn.execute(_LIST_WORKSPACES)
        rows = await cur.fetchall()
    return {"workspaces": [dict(row) for row in rows]}


@router.post("/workspace/{workspace_id}/duplicate")
async def duplicate_workspace(workspace_id: WorkspaceId, pool=Depends(db_pool)):
    """Copy all checkpoint rows (and memory notes) for a session into a new
    session id, atomically: a failure half-way leaves no partial copy."""
    new_id = f"ws_{uuid4()}"
    async with pool.connection() as conn:
        async with conn.transaction():
            cur = await conn.execute(
                "SELECT 1 FROM checkpoints WHERE thread_id = %s LIMIT 1", (workspace_id,)
            )
            if await cur.fetchone() is None:
                raise HTTPException(status_code=404, detail="Workspace not found.")
            await conn.execute(
                """
                INSERT INTO checkpoints
                    (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
                SELECT %s, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
                FROM checkpoints WHERE thread_id = %s
                """,
                (new_id, workspace_id),
            )
            await conn.execute(
                """
                INSERT INTO checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
                SELECT %s, checkpoint_ns, channel, version, type, blob
                FROM checkpoint_blobs WHERE thread_id = %s
                """,
                (new_id, workspace_id),
            )
            await conn.execute(
                """
                INSERT INTO checkpoint_writes
                    (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, blob)
                SELECT %s, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, blob
                FROM checkpoint_writes WHERE thread_id = %s
                """,
                (new_id, workspace_id),
            )
            await conn.execute(
                """
                INSERT INTO workspace_meta (workspace_id, name)
                SELECT %s, LEFT(name || ' (copy)', 80)
                FROM workspace_meta WHERE workspace_id = %s
                ON CONFLICT (workspace_id) DO NOTHING
                """,
                (new_id, workspace_id),
            )
            await conn.execute(
                """
                INSERT INTO agentsphere_memory_notes (workspace_id, source, content, content_hash, created_at)
                SELECT %s, source, content, content_hash, created_at
                FROM agentsphere_memory_notes WHERE workspace_id = %s
                ON CONFLICT (workspace_id, content_hash) DO NOTHING
                """,
                (new_id, workspace_id),
            )
    return {"workspace_id": new_id, "source_workspace_id": workspace_id}


@router.delete("/workspace/{workspace_id}")
async def delete_workspace(workspace_id: WorkspaceId, pool=Depends(db_pool)):
    """Permanently delete every row that belongs to one workspace: LangGraph
    checkpoints, telemetry, its name and its memory notes (which hold the
    uploaded file context and must not outlive the workspace)."""
    try:
        async with pool.connection() as conn:
            async with conn.transaction():
                for table in _CHECKPOINT_TABLES:
                    await conn.execute(
                        sql.SQL("DELETE FROM {} WHERE thread_id = %s").format(sql.Identifier(table)),
                        (workspace_id,),
                    )
                await conn.execute(
                    "DELETE FROM agent_telemetry WHERE workspace_id = %s OR thread_id = %s",
                    (workspace_id, workspace_id),
                )
                await conn.execute(
                    "DELETE FROM agentsphere_memory_notes WHERE workspace_id = %s", (workspace_id,)
                )
                await conn.execute("DELETE FROM workspace_meta WHERE workspace_id = %s", (workspace_id,))
    except psycopg.Error as exc:
        raise HTTPException(
            status_code=500, detail=public_error(exc, context="Deleting the workspace")
        ) from exc
    return {"status": "deleted", "workspace_id": workspace_id}


@router.get("/workspace/{workspace_id}/state")
async def workspace_state(workspace_id: WorkspaceId, compiled=Depends(get_graph)):
    """Return the latest checkpoint state before the live socket connects."""
    try:
        return await load_state_payload(compiled, workspace_id)
    except Exception as exc:
        raise HTTPException(
            status_code=500, detail=public_error(exc, context="Loading the workspace state")
        ) from exc


async def load_state_payload(compiled, workspace_id: str) -> dict:
    run_config = {"configurable": {"thread_id": workspace_id}}
    try:
        snapshot = await compiled.aget_state(run_config)
    except psycopg.OperationalError:
        log.warning("Workspace %s: stale DB connection while loading state, retrying once.", workspace_id)
        snapshot = await compiled.aget_state(run_config)
    return rehydrate_payload(snapshot)
