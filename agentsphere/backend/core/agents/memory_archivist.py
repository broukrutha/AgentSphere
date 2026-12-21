"""memory_archivist: workspace history retrieval with NO embedding provider.

Uses Postgres full-text search on the application database through the
shared async connection pool (no extra connection per call, no thread hop).
The table and its GIN index are created at startup (core/db.py).
No language model is called, so this agent reports zero tokens.
"""

import hashlib
import re
import time

from core.common import AgentExecutionError, AgentResult
from core.db import get_pool
from core.state import WorkspaceState

TOP_K = 4
MAX_STORED_CHARS = 200_000  # keep each note well under tsvector's 1 MB limit
MAX_QUERY_TERMS = 12


def _or_query(prompt: str) -> str:
    """Turn a prompt into 'a OR b OR c' for websearch_to_tsquery."""
    words = re.findall(r"[A-Za-z0-9_]{4,}", (prompt or "").lower())
    unique = list(dict.fromkeys(words))[:MAX_QUERY_TERMS]
    return " OR ".join(unique)


def _format(rows) -> str:
    return "\n\n---\n\n".join(
        f"[{row['source']} @ {row['created_at'].isoformat() if row['created_at'] else 'n/a'}]\n"
        f"{row['content']}"
        for row in rows
    )


async def _write_file_context(conn, workspace_id: str, file_context: str) -> None:
    """Store the current file_context once per workspace (deduplicated by hash)."""
    text = (file_context or "").strip()[:MAX_STORED_CHARS]
    if not text:
        return
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    await conn.execute(
        """
        INSERT INTO agentsphere_memory_notes (workspace_id, source, content, content_hash)
        VALUES (%s, 'file_context', %s, %s)
        ON CONFLICT (workspace_id, content_hash) DO NOTHING
        """,
        (workspace_id, text, digest),
    )


async def _read_relevant_context(conn, workspace_id: str, user_prompt: str) -> str:
    query = _or_query(user_prompt)
    rows = []
    if query:
        cur = await conn.execute(
            """
            SELECT source, created_at, content
            FROM agentsphere_memory_notes
            WHERE workspace_id = %s AND tsv @@ websearch_to_tsquery('english', %s)
            ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', %s)) DESC,
                     created_at DESC
            LIMIT %s
            """,
            (workspace_id, query, query, TOP_K),
        )
        rows = await cur.fetchall()
    if not rows:
        # No keyword match: fall back to the most recent notes for this workspace.
        cur = await conn.execute(
            """
            SELECT source, created_at, content
            FROM agentsphere_memory_notes
            WHERE workspace_id = %s
            ORDER BY created_at DESC
            LIMIT %s
            """,
            (workspace_id, TOP_K),
        )
        rows = await cur.fetchall()
    if not rows:
        return "No relevant historical context found for this workspace."
    return _format(rows)


async def run_memory_archivist(state: WorkspaceState) -> AgentResult:
    workspace_id = state.get("workspace_id", "")
    if not workspace_id:
        raise AgentExecutionError(
            "workspace_id missing from state: it must be set on WorkspaceState "
            "(same id used as the checkpointer's thread_id) before memory_archivist "
            "can scope reads/writes safely."
        )
    pool = get_pool()
    if pool is None:
        raise AgentExecutionError("memory_archivist needs the database, which is not ready.")

    start = time.perf_counter()
    try:
        async with pool.connection() as conn:
            await _write_file_context(conn, workspace_id, state.get("file_context", ""))
            artifact = await _read_relevant_context(conn, workspace_id, state["user_prompt"])
    except AgentExecutionError:
        raise
    except Exception as exc:
        raise AgentExecutionError.from_exception(exc, "memory_archivist") from exc

    return AgentResult(
        artifact=artifact,
        tokens=0,
        latency_ms=int((time.perf_counter() - start) * 1000),
    )
