"""Postgres connection pool and application schema.

LangGraph's AsyncPostgresSaver owns the checkpoint tables (created by
``checkpointer.setup()``); this module owns everything else.
"""

from __future__ import annotations

import os

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from core.config import env_int

_pool: AsyncConnectionPool | None = None


def require_database_url() -> str:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError(
            "DATABASE_URL is not set. Add a Postgres connection string "
            "(postgresql://user:pass@host:5432/db) to backend/.env."
        )
    return database_url


def build_pool(database_url: str) -> AsyncConnectionPool:
    return AsyncConnectionPool(
        conninfo=database_url,
        min_size=1,
        max_size=env_int("DB_POOL_MAX_SIZE", 10, minimum=2),
        open=False,
        check=AsyncConnectionPool.check_connection,
        kwargs={
            "autocommit": True,
            # Same setting LangGraph's own Postgres saver uses.
            "prepare_threshold": 0,
            "row_factory": dict_row,
            # TCP keepalives so a half-dead connection (e.g. a suspended
            # serverless Postgres) is detected and recycled quickly.
            "keepalives": 1,
            "keepalives_idle": 30,
            "keepalives_interval": 10,
            "keepalives_count": 3,
        },
    )


def set_pool(pool: AsyncConnectionPool | None) -> None:
    global _pool
    _pool = pool


def get_pool() -> AsyncConnectionPool | None:
    return _pool


SCHEMA_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS agent_registry (
        id TEXT PRIMARY KEY,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL,
        temperature DOUBLE PRECISION NOT NULL CHECK (temperature >= 0 AND temperature <= 2),
        tools JSONB NOT NULL DEFAULT '[]'::jsonb,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS mcp_servers (
        name TEXT PRIMARY KEY,
        transport TEXT NOT NULL CHECK (transport IN ('stdio','http')),
        command TEXT,
        args JSONB NOT NULL DEFAULT '[]'::jsonb,
        url TEXT,
        env_vars JSONB NOT NULL DEFAULT '[]'::jsonb,
        auth_env TEXT,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS agent_telemetry (
        id BIGSERIAL PRIMARY KEY,
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        agent_name TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        workspace_id TEXT,
        thread_id TEXT,
        success BOOLEAN NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        model TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    )
    """,
    "CREATE INDEX IF NOT EXISTS agent_telemetry_occurred_at_idx ON agent_telemetry (occurred_at DESC)",
    "CREATE INDEX IF NOT EXISTS agent_telemetry_search_idx "
    "ON agent_telemetry (agent_name, workspace_id, thread_id)",
    """
    CREATE TABLE IF NOT EXISTS workspace_meta (
        workspace_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
    """,
    # memory_archivist: Postgres full-text search, no embedding provider needed.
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
    "CREATE INDEX IF NOT EXISTS agentsphere_memory_notes_tsv_idx ON agentsphere_memory_notes USING GIN (tsv)",
)


async def ensure_schema(pool: AsyncConnectionPool, agent_defaults: dict[str, dict]) -> None:
    async with pool.connection() as conn:
        async with conn.transaction():
            for statement in SCHEMA_STATEMENTS:
                await conn.execute(statement)
            for agent_id, defaults in agent_defaults.items():
                await conn.execute(
                    """
                    INSERT INTO agent_registry (id, system_prompt, model, temperature, tools)
                    VALUES (%s, %s, %s, %s, '[]'::jsonb)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (agent_id, defaults["system_prompt"], defaults["model"], defaults["temperature"]),
                )
