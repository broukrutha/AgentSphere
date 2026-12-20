"""memory_archivist: workspace history retrieval with NO embedding provider.

Groq offers no embeddings API, so instead of vector search this uses
Postgres full-text search on the same database (DATABASE_URL). Nothing
extra to configure: the table and index are created on first use, and no
language model is called.
"""
import asyncio
import hashlib
import os
import re
import time

import psycopg

from core.common import AgentResult, AgentExecutionError
from core.state import WorkspaceState

TOP_K = 4
MAX_STORED_CHARS = 200_000   # keep each note well under tsvector's 1 MB limit
MAX_QUERY_TERMS = 12

_schema_ready = False


def _get_dsn() -> str:
    raw = os.getenv("DATABASE_URL")
    if not raw:
        raise AgentExecutionError(
            "DATABASE_URL is not set. memory_archivist needs it to reach Postgres."
        )
    return raw


def _connect() -> psycopg.Connection:
    # prepare_threshold=None: safe behind Neon's pooled (pgbouncer) endpoint.
    return psycopg.connect(_get_dsn(), autocommit=True, prepare_threshold=None)


def _ensure_schema(conn: psycopg.Connection) -> None:
    global _schema_ready
    if _schema_ready:
        return
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS agentsphere_memory_notes (
            id           BIGSERIAL PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            source       TEXT NOT NULL DEFAULT 'file_context',
            content      TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            tsv          TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
            UNIQUE (workspace_id, content_hash)
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS agentsphere_memory_notes_tsv_idx "
        "ON agentsphere_memory_notes USING GIN (tsv)"
    )
    _schema_ready = True


def _write_file_context(conn: psycopg.Connection, workspace_id: str, file_context: str) -> int:
    """Store the current file_context once per workspace (deduplicated by hash)."""
    text = (file_context or "").strip()[:MAX_STORED_CHARS]
    if not text:
        return 0
    digest = hashlib.md5(text.encode("utf-8"), usedforsecurity=False).hexdigest()  # dedupe key, not security
    conn.execute(
        """
        INSERT INTO agentsphere_memory_notes (workspace_id, source, content, content_hash)
        VALUES (%s, 'file_context', %s, %s)
        ON CONFLICT (workspace_id, content_hash) DO NOTHING
        """,
        (workspace_id, text, digest),
    )
    return len(text.split())


def _or_query(prompt: str) -> str:
    """Turn a prompt into 'a OR b OR c' for websearch_to_tsquery."""
    words = re.findall(r"[A-Za-z0-9_]{4,}", (prompt or "").lower())
    unique = list(dict.fromkeys(words))[:MAX_QUERY_TERMS]
    return " OR ".join(unique)


def _format(rows) -> str:
    return "\n\n---\n\n".join(
        f"[{source} @ {created.isoformat() if created else 'n/a'}]\n{content}"
        for source, created, content in rows
    )


def _read_relevant_context(conn: psycopg.Connection, workspace_id: str, user_prompt: str) -> str:
    query = _or_query(user_prompt)
    rows = []
    if query:
        rows = conn.execute(
            """
            SELECT source, created_at, content
            FROM agentsphere_memory_notes
            WHERE workspace_id = %s AND tsv @@ websearch_to_tsquery('english', %s)
            ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', %s)) DESC,
                     created_at DESC
            LIMIT %s
            """,
            (workspace_id, query, query, TOP_K),
        ).fetchall()
    if not rows:
        # No keyword match: fall back to the most recent notes for this workspace.
        rows = conn.execute(
            """
            SELECT source, created_at, content
            FROM agentsphere_memory_notes
            WHERE workspace_id = %s
            ORDER BY created_at DESC
            LIMIT %s
            """,
            (workspace_id, TOP_K),
        ).fetchall()
    if not rows:
        return "No relevant historical context found for this workspace."
    return _format(rows)


def _run_memory_archivist_sync(
    workspace_id: str, user_prompt: str, file_context: str
) -> AgentResult:
    start = time.perf_counter()
    try:
        with _connect() as conn:
            _ensure_schema(conn)
            written_words = _write_file_context(conn, workspace_id, file_context)
            artifact = _read_relevant_context(conn, workspace_id, user_prompt)
    except AgentExecutionError:
        raise
    except Exception as exc:
        raise AgentExecutionError(f"memory_archivist failed: {exc}") from exc

    latency_ms = int((time.perf_counter() - start) * 1000)
    # No LLM call here, so approximate token cost from word counts.
    tokens = written_words + len(user_prompt.split()) + len(artifact.split())
    return AgentResult(artifact=artifact, tokens=tokens, latency_ms=latency_ms)


async def run_memory_archivist(state: WorkspaceState) -> AgentResult:
    workspace_id = state.get("workspace_id", "")
    if not workspace_id:
        raise AgentExecutionError(
            "workspace_id missing from state: main.py must set it on WorkspaceState "
            "(same id used as the checkpointer's thread_id) before memory_archivist "
            "can scope reads/writes safely."
        )

    return await asyncio.to_thread(
        _run_memory_archivist_sync,
        workspace_id,
        state["user_prompt"],
        state.get("file_context", ""),
    )