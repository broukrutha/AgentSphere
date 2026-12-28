"""Completed results in the existing LangGraph checkpoint store."""
from fastapi import HTTPException
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

from core.graph import compile_graph

# Input, retry and cancellation checkpoints can still hold the last result.
# Only the checkpoint that wrote a new nonempty artifact counts. Compare
# versions (not file contents) so two identical runs are both recoverable.
_RESULT_ROWS = """
    FROM checkpoints c
    LEFT JOIN checkpoints parent
      ON (parent.thread_id, parent.checkpoint_ns, parent.checkpoint_id)
       = (c.thread_id, c.checkpoint_ns, c.parent_checkpoint_id)
    WHERE c.thread_id = %s AND c.checkpoint_ns = ''
      AND c.checkpoint->'channel_values'->>'final_artifact' <> ''
      AND c.checkpoint->'channel_versions'->'final_artifact'
          IS DISTINCT FROM parent.checkpoint->'channel_versions'->'final_artifact'
"""


async def list_results(conn, workspace_id: str, before: str | None, limit: int):
    # Do not deserialize specialist outputs, tool arguments or uploaded files
    # to render a page of titles. Fetch one extra row to detect the last page.
    cursor = await conn.execute(
        """
        SELECT c.checkpoint_id AS id, c.checkpoint->>'ts' AS created_at,
               LEFT(c.checkpoint->'channel_values'->>'user_prompt', 240) AS prompt,
               (c.checkpoint->'channel_values'->>'total_tokens')::bigint AS tokens,
               c.checkpoint->'channel_values'->>'mode' AS mode
        """ + _RESULT_ROWS + """
          AND (%s::text IS NULL OR c.checkpoint_id < %s)
        ORDER BY c.checkpoint_id DESC LIMIT %s
        """,
        (workspace_id, before, before, limit + 1),
    )
    rows = await cursor.fetchall()
    return {"items": rows[:limit], "next": rows[limit - 1]["id"] if len(rows) > limit else None}


async def get_result(conn, workspace_id: str, result_id: str):
    cursor = await conn.execute(
        """
        SELECT c.checkpoint_id AS id, c.checkpoint->'channel_values'->>'user_prompt' AS prompt,
               c.checkpoint->'channel_values'->>'final_artifact' AS artifact
        """ + _RESULT_ROWS + " AND c.checkpoint_id = %s",
        (workspace_id, result_id),
    )
    result = await cursor.fetchone()
    if not result:
        raise HTTPException(status_code=404, detail="Saved result not found in this workspace.")
    return result


async def copy_result(conn, workspace_id: str, result_id: str, new_id: str):
    """Seed an independent workspace from one finished result, without running agents."""
    # Both the name and the new checkpoint must commit together. The server
    # normally uses an autocommit pool, so bind the saver to this connection.
    async with conn.transaction():
        await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        await get_result(conn, workspace_id, result_id)
        graph = compile_graph(checkpointer=AsyncPostgresSaver(conn))
        snapshot = await graph.aget_state({
            "configurable": {"thread_id": workspace_id, "checkpoint_id": result_id},
        })
        # No uploaded context, tool arguments, pending work or earlier versions.
        fields = (
            "user_prompt", "execution_plan", "agent_tasks", "orchestrator_model",
            "specialist_name", "specialist_output", "agent_meta", "final_artifact",
            "total_tokens", "total_latency",
        )
        values = {key: snapshot.values[key] for key in fields if key in snapshot.values}
        await graph.aupdate_state(
            {"configurable": {"thread_id": new_id}},
            {**values, "workspace_id": new_id},
            as_node="merger",
        )
        cursor = await conn.execute(
            """
            INSERT INTO workspace_meta (workspace_id, name)
            VALUES (%s, LEFT(COALESCE(
                (SELECT name FROM workspace_meta WHERE workspace_id = %s),
                'Saved result'), 73) || ' (copy)')
            RETURNING name
            """,
            (new_id, workspace_id),
        )
        return {"workspace_id": new_id, "name": (await cursor.fetchone())["name"]}
