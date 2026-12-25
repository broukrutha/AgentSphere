"""memory_archivist: workspace history retrieval with NO embedding provider.

Groq offers no embeddings API, so instead of vector search this uses
Postgres full-text search on the same database (DATABASE_URL). Nothing
extra to configure: the table and index are created on first use, and no
language model is called.
"""
import asyncio
import hashlib
import logging
import os
import re
import time
import weakref

import psycopg
from psycopg import errors as pg_errors

from core import events
from core.common import AgentResult, AgentExecutionError
from core.state import WorkspaceState

logger = logging.getLogger(__name__)

TOP_K = 4
MAX_STORED_CHARS = 200_000   # keep each note well under tsvector's 1 MB limit
MAX_RETURNED_CHARS = 24_000
MAX_QUERY_TERMS = 12
MAX_QUERY_SCAN_CHARS = 2000

_STOPWORDS = frozenset({
    "the", "and", "for", "are", "but", "not", "you", "all", "can", "had",
    "her", "was", "one", "our", "out", "day", "get", "has", "him", "his",
    "how", "its", "may", "new", "now", "old", "see", "two", "way", "who",
    "did", "let", "put", "say", "she", "too", "use", "is", "it", "in", "on",
    "at", "to", "of", "as", "by", "or", "an", "be", "do", "if", "me", "my",
    "no", "so", "up", "we", "with", "this", "that", "from", "have", "they",
    "will", "what", "when", "your", "about", "into", "more", "some", "than",
    "them", "then", "very", "were", "been", "also", "just", "like", "only",
    "over", "such", "make", "need", "want", "does", "each", "much",
})

_SCHEMA_DDL = (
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
    """,
    "CREATE INDEX IF NOT EXISTS agentsphere_memory_notes_tsv_idx "
    "ON agentsphere_memory_notes USING GIN (tsv)",
    "CREATE INDEX IF NOT EXISTS agentsphere_memory_notes_ws_created_idx "
    "ON agentsphere_memory_notes (workspace_id, created_at DESC)",
)

_SEARCH_SQL = """
WITH q AS (SELECT websearch_to_tsquery('english', %s) AS tsq)
SELECT source, created_at, content
FROM agentsphere_memory_notes, q
WHERE workspace_id = %s AND tsv @@ q.tsq
ORDER BY ts_rank_cd(tsv, q.tsq) DESC, created_at DESC
LIMIT %s
"""

_RECENT_SQL = """
SELECT source, created_at, content
FROM agentsphere_memory_notes
WHERE workspace_id = %s
ORDER BY created_at DESC
LIMIT %s
"""

_INSERT_SQL = """
INSERT INTO agentsphere_memory_notes (workspace_id, source, content, content_hash)
VALUES (%s, 'file_context', %s, %s)
ON CONFLICT (workspace_id, content_hash) DO NOTHING
"""

_COPY_SQL = """
INSERT INTO agentsphere_memory_notes (workspace_id, source, content, content_hash)
SELECT %s, source, content, content_hash
FROM agentsphere_memory_notes
WHERE workspace_id = %s
ON CONFLICT (workspace_id, content_hash) DO NOTHING
"""

_pool = None
_schema_ready = False
_async_schema_ready = False
_loop_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = weakref.WeakKeyDictionary()


def configure_memory(pool) -> None:
    """Attach (or clear) the shared AsyncConnectionPool for memory storage."""
    global _pool, _schema_ready, _async_schema_ready
    _pool = pool
    _schema_ready = False
    _async_schema_ready = False


def _get_loop_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    lock = _loop_locks.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _loop_locks[loop] = lock
    return lock


async def ensure_memory_schema(pool) -> None:
    """Ensure the memory table and indexes exist using the given async pool."""
    global _schema_ready, _async_schema_ready
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            for ddl in _SCHEMA_DDL:
                await cur.execute(ddl)
    _schema_ready = True
    _async_schema_ready = True


async def copy_memory_notes(conn, src_workspace_id: str, dst_workspace_id: str) -> int:
    """Copy deduplicated memory notes from one workspace to another."""
    if not isinstance(src_workspace_id, str) or not src_workspace_id.strip():
        raise ValueError("src_workspace_id must be a non-empty string.")
    if not isinstance(dst_workspace_id, str) or not dst_workspace_id.strip():
        raise ValueError("dst_workspace_id must be a non-empty string.")
    async with conn.cursor() as cur:
        await cur.execute(_COPY_SQL, (dst_workspace_id, src_workspace_id))
        return max(0, cur.rowcount or 0)


def _clean_text(text: str) -> str:
    return (text or "").replace("\x00", "")


def _prepare_note(file_context: str) -> tuple[str, str]:
    text = _clean_text(file_context).strip()[:MAX_STORED_CHARS]
    if not text:
        return "", ""
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return text, digest


def _row_fields(row) -> tuple:
    if isinstance(row, dict):
        return row.get("source"), row.get("created_at"), row.get("content")
    return row[0], row[1], row[2]


def _get_dsn() -> str:
    raw = os.getenv("DATABASE_URL")
    if not raw:
        raise AgentExecutionError(
            "DATABASE_URL is not set. memory_archivist needs it to reach Postgres.",
            node_name=events.current_node(),
        )
    return raw


def _connect() -> psycopg.Connection:
    # prepare_threshold=None: safe behind Neon's pooled (pgbouncer) endpoint.
    return psycopg.connect(
        _get_dsn(),
        autocommit=True,
        prepare_threshold=None,
        connect_timeout=10,
        options="-c statement_timeout=10000",
    )


def _ensure_schema(conn: psycopg.Connection) -> None:
    global _schema_ready
    if _schema_ready:
        return
    for ddl in _SCHEMA_DDL:
        conn.execute(ddl)
    _schema_ready = True


def _write_file_context(conn: psycopg.Connection, workspace_id: str, file_context: str) -> int:
    """Store the current file_context once per workspace (deduplicated by SHA-256)."""
    text, digest = _prepare_note(file_context)
    if not text:
        return 0
    cur = conn.execute(_INSERT_SQL, (workspace_id, text, digest))
    return max(0, cur.rowcount or 0)


def _or_query(prompt: str) -> str:
    """Turn a prompt into 'a OR b OR c' for websearch_to_tsquery."""
    snippet = _clean_text(prompt)[:MAX_QUERY_SCAN_CHARS].lower()
    words = re.findall(r"\w{2,}", snippet)
    unique: list[str] = []
    seen: set[str] = set()
    for word in words:
        if word in _STOPWORDS or word in seen:
            continue
        seen.add(word)
        unique.append(word)
        if len(unique) >= MAX_QUERY_TERMS:
            break
    return " OR ".join(unique)


def _format(rows) -> str:
    parts = []
    for row in rows:
        source, created, content = _row_fields(row)
        parts.append(f"[{source} @ {created.isoformat() if created else 'n/a'}]\n{content}")
    joined = "\n\n---\n\n".join(parts)
    if len(joined) > MAX_RETURNED_CHARS:
        marker = "\n...[truncated for length]"
        joined = joined[: MAX_RETURNED_CHARS - len(marker)] + marker
    return joined


def _read_relevant_context(conn: psycopg.Connection, workspace_id: str, user_prompt: str) -> str:
    query = _or_query(user_prompt)
    rows = []
    if query:
        rows = conn.execute(_SEARCH_SQL, (query, workspace_id, TOP_K)).fetchall()
    if not rows:
        # No keyword match: fall back to the most recent notes for this workspace.
        rows = conn.execute(_RECENT_SQL, (workspace_id, TOP_K)).fetchall()
    if not rows:
        return "No relevant historical context found for this workspace."
    return _format(rows)


async def _ensure_async_schema_locked(pool) -> None:
    if _async_schema_ready and _schema_ready:
        return
    async with _get_loop_lock():
        if _async_schema_ready and _schema_ready:
            return
        await ensure_memory_schema(pool)


async def _run_with_pool(
    pool, workspace_id: str, user_prompt: str, file_context: str
) -> str:
    global _schema_ready, _async_schema_ready
    await _ensure_async_schema_locked(pool)
    for attempt in range(2):
        try:
            async with pool.connection() as conn:
                async with conn.cursor() as cur:
                    query = _or_query(user_prompt)
                    rows = []
                    if query:
                        await cur.execute(_SEARCH_SQL, (query, workspace_id, TOP_K))
                        rows = await cur.fetchall()
                    if not rows:
                        await cur.execute(_RECENT_SQL, (workspace_id, TOP_K))
                        rows = await cur.fetchall()
                    artifact = (
                        _format(rows)
                        if rows
                        else "No relevant historical context found for this workspace."
                    )
                    # Insert after reading so the current run does not self-echo.
                    text, digest = _prepare_note(file_context)
                    if text:
                        await cur.execute(_INSERT_SQL, (workspace_id, text, digest))
                    return artifact
        except pg_errors.UndefinedTable:
            _schema_ready = False
            _async_schema_ready = False
            if attempt == 0:
                await _ensure_async_schema_locked(pool)
                continue
            raise
    return "No relevant historical context found for this workspace."


def _run_memory_archivist_sync(
    workspace_id: str, user_prompt: str, file_context: str
) -> AgentResult:
    global _schema_ready
    start = time.perf_counter()
    try:
        with _connect() as conn:
            for attempt in range(2):
                try:
                    _ensure_schema(conn)
                    # Query history before inserting current file_context (no self-echo).
                    artifact = _read_relevant_context(conn, workspace_id, user_prompt)
                    _write_file_context(conn, workspace_id, file_context)
                    break
                except pg_errors.UndefinedTable:
                    _schema_ready = False
                    if attempt == 0:
                        continue
                    raise
    except AgentExecutionError:
        raise
    except Exception as exc:
        logger.warning("memory_archivist database error for workspace '%s': %s", workspace_id, exc)
        raise AgentExecutionError(
            f"memory_archivist failed: database error ({type(exc).__name__}).",
            node_name=events.current_node(),
        ) from exc

    latency_ms = int((time.perf_counter() - start) * 1000)
    return AgentResult(artifact=artifact, tokens=0, latency_ms=latency_ms)


async def run_memory_archivist(state: WorkspaceState) -> AgentResult:
    workspace_id = state.get("workspace_id")
    if not isinstance(workspace_id, str) or not workspace_id.strip():
        raise AgentExecutionError(
            "workspace_id missing from state: main.py must set it on WorkspaceState "
            "(same id used as the checkpointer's thread_id) before memory_archivist "
            "can scope reads/writes safely.",
            node_name=events.current_node(),
        )

    user_prompt = state.get("user_prompt") or ""
    file_context = state.get("file_context") or ""

    if _pool is not None:
        start = time.perf_counter()
        try:
            artifact = await _run_with_pool(_pool, workspace_id, user_prompt, file_context)
        except asyncio.CancelledError:
            raise
        except AgentExecutionError:
            raise
        except Exception as exc:
            logger.warning("memory_archivist pool error for workspace '%s': %s", workspace_id, exc)
            raise AgentExecutionError(
                f"memory_archivist failed: database error ({type(exc).__name__}).",
                node_name=events.current_node(),
            ) from exc
        return AgentResult(
            artifact=artifact,
            tokens=0,
            latency_ms=int((time.perf_counter() - start) * 1000),
        )

    return await asyncio.to_thread(
        _run_memory_archivist_sync,
        workspace_id,
        user_prompt,
        file_context,
    )