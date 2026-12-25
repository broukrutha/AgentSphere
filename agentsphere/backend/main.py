import os
import json
import threading
import time
import traceback
from urllib.parse import urlsplit
from uuid import uuid4
import io
import re
import zipfile
from contextlib import asynccontextmanager
from typing import Literal
import asyncio
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from fastapi.middleware.cors import CORSMiddleware
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.types import Command

from core.common import normalize_model
from core.llm import is_legacy_openai_model, parse_model, provider_status, router as llm_router
from core.research import search_backends
from core.runs import now_ms, runs
from core.mcp_client import get_mcp, validate_mcp_server_config
from core.graph import compile_graph, HITL_NODES
from core.agents import AGENT_DEFAULTS, AGENT_REGISTRY
from core.agents.memory_archivist import (
    configure_memory,
    copy_memory_notes,
    ensure_memory_schema,
)
from core.registry import configure_registry
from core.telemetry import configure as configure_telemetry


# Move registry rows off retired providers on startup (see lifespan).
MIGRATE_LEGACY_MODELS = os.getenv("MIGRATE_LEGACY_MODELS", "true").strip().lower() not in {
    "0", "false", "no", "off",
}

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_STATE_CHANGING_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})
DEPLOY_EXPORT_MAX_BODY_BYTES = 25 * 1024 * 1024  # 25 MB
DEFAULT_GRAPH_RECURSION_LIMIT = 40
MAX_WS_PROMPT_CHARS = 100_000
MAX_WS_FILE_CONTEXT_CHARS = 500_000
ALLOWED_WS_MODES = frozenset({"creator", "modifier"})

_workspace_locks: dict[str, tuple[asyncio.Lock, int]] = {}


@asynccontextmanager
async def _workspace_lock(workspace_id: str):
    """Serialize check-then-act state transitions per workspace."""
    entry = _workspace_locks.get(workspace_id)
    if entry is None:
        lock, refs = asyncio.Lock(), 0
    else:
        lock, refs = entry
    _workspace_locks[workspace_id] = (lock, refs + 1)
    try:
        async with lock:
            yield
    finally:
        cur_lock, cur_refs = _workspace_locks[workspace_id]
        if cur_refs <= 1:
            _workspace_locks.pop(workspace_id, None)
        else:
            _workspace_locks[workspace_id] = (cur_lock, cur_refs - 1)


def _validate_workspace_id(workspace_id: str) -> str:
    if not _SAFE_ID_RE.fullmatch(workspace_id):
        raise HTTPException(
            status_code=400,
            detail="Invalid workspace_id: must be 1-128 characters containing only letters, numbers, '_' or '-'.",
        )
    return workspace_id


def _parse_recursion_limit() -> int:
    raw = os.getenv("GRAPH_RECURSION_LIMIT", str(DEFAULT_GRAPH_RECURSION_LIMIT)).strip()
    try:
        limit = int(raw)
    except ValueError as exc:
        raise RuntimeError(f"GRAPH_RECURSION_LIMIT must be an integer, got {raw!r}.") from exc
    if limit < 10 or limit > 500:
        raise RuntimeError(f"GRAPH_RECURSION_LIMIT must be between 10 and 500, got {limit}.")
    return limit


def _require_database_url() -> str:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError(
            "DATABASE_URL is not set. Add your Neon connection string "
            "(postgresql://user:pass@host/db?sslmode=require) to backend/.env."
        )
    return database_url


def _build_pool(database_url: str) -> AsyncConnectionPool:
    return AsyncConnectionPool(
        conninfo=database_url,
        min_size=1,
        max_size=10,
        open=False,
        check=AsyncConnectionPool.check_connection,
        kwargs={
            "autocommit": True,
            "prepare_threshold": 0,
            "row_factory": dict_row,
            # TCP keepalives so a half-dead connection (Neon suspended but
            # the client hasn't noticed yet) gets detected and recycled
            # quickly instead of hanging or silently failing mid-request.
            "keepalives": 1,
            "keepalives_idle": 30,
            "keepalives_interval": 10,
            "keepalives_count": 3,
        },
    )


async def _seed_registry(cur) -> None:
    """Insert missing agents with their defaults. Rows on a provider we no
    longer run (Ollama, xAI, Hugging Face, OpenAI's gpt-oss on Groq, empty...)
    move to the agent's current default; Groq and Gemini choices are kept
    (normalizing legacy 'google:' prefixes to 'gemini:')."""
    for agent_id, defaults in AGENT_DEFAULTS.items():
        await cur.execute(
            """
            INSERT INTO agent_registry (id, system_prompt, model, temperature, tools)
            VALUES (%s, %s, %s, %s, %s::jsonb)
            ON CONFLICT (id) DO NOTHING
            """,
            (agent_id, defaults["system_prompt"], defaults["model"], defaults["temperature"], "[]"),
        )
        if MIGRATE_LEGACY_MODELS:
            await cur.execute(
                """
                UPDATE agent_registry
                SET model = 'gemini:' || regexp_replace(
                        btrim(substring(model from position(':' in model) + 1)),
                        '^models/', '', 'i'
                    ),
                    updated_at = NOW()
                WHERE id = %s
                  AND model ~* '^\\s*google:\\s*(models/)?[^[:space:]]+'
                """,
                (agent_id,),
            )
            await cur.execute(
                """
                UPDATE agent_registry SET model = %s, updated_at = NOW()
                WHERE id = %s AND (
                    model ~* '^\\s*groq:\\s*openai/'
                    OR NOT (model ~* '^\\s*(groq|gemini):\\s*[^[:space:]]+')
                )
                """,
                (defaults["model"], agent_id),
            )


@asynccontextmanager
async def lifespan(app: FastAPI):
    database_url = _require_database_url()
    recursion_limit = _parse_recursion_limit()
    app.state.agentsphere_shutting_down = False
    app.state.agentsphere_recursion_limit = recursion_limit

    pool = _build_pool(database_url)
    await pool.open(wait=True)

    try:
        checkpointer = AsyncPostgresSaver(pool)
        await checkpointer.setup()
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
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
                    """
                )
                await cur.execute(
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
                    """
                )
                await cur.execute(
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
                    """
                )
                await cur.execute(
                    "CREATE INDEX IF NOT EXISTS agent_telemetry_occurred_at_idx "
                    "ON agent_telemetry (occurred_at DESC)"
                )
                await cur.execute(
                    "CREATE INDEX IF NOT EXISTS agent_telemetry_search_idx "
                    "ON agent_telemetry (agent_name, workspace_id, thread_id)"
                )
                await cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS workspace_meta (
                        workspace_id TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    )
                    """
                )
                await _seed_registry(cur)

        app.state.agentsphere_pool = pool
        configure_registry(pool)
        configure_telemetry(pool)
        await ensure_memory_schema(pool)
        configure_memory(pool)

        # Connect every enabled MCP server. A failing server only logs a
        # status; it never blocks the app from booting.
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute("SELECT * FROM mcp_servers WHERE enabled = TRUE")
                server_rows = [dict(r) for r in await cur.fetchall()]
        await get_mcp().start(server_rows)

        app.state.agentsphere_checkpointer = checkpointer
        app.state.agentsphere_graph = compile_graph(checkpointer=checkpointer)

        yield
    finally:
        app.state.agentsphere_shutting_down = True
        for label, step in (
            ("runs", runs.shutdown),
            ("llm router", llm_router.close_all),
            ("mcp", get_mcp().stop),
            ("db pool", pool.close),
        ):
            try:
                await step()
            except Exception as exc:
                print(f"Warning: error shutting down {label}: {exc}")
        app.state.agentsphere_pool = None
        app.state.agentsphere_graph = None
        app.state.agentsphere_checkpointer = None
        app.state.agentsphere_shutting_down = False
        configure_registry(None)
        configure_telemetry(None)
        configure_memory(None)


APP_VERSION = "0.8.0"

app = FastAPI(title="AgentSphere", version=APP_VERSION, lifespan=lifespan)
app.state.agentsphere_pool = None
app.state.agentsphere_graph = None
app.state.agentsphere_checkpointer = None
app.state.agentsphere_shutting_down = False


def _normalize_origin(origin: str) -> str:
    s = origin.strip().rstrip("/")
    if s == "*":
        return s
    parsed = urlsplit(s)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    return s.lower()


_allowed_origins = [
    _normalize_origin(o)
    for o in os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",")
    if o.strip()
]


def _origin_allowed(origin: str | None) -> bool:
    """CORS does not cover WebSockets: without this check any website open in
    the user's browser could drive a local AgentSphere (run prompts on their
    Groq key, approve its own tool calls). Browsers always send Origin on a
    WebSocket handshake; non-browser clients (scripts, tests) send none."""
    if origin is None or "*" in _allowed_origins:
        return True
    return _normalize_origin(origin) in _allowed_origins


class _OriginAndBodyLimitMiddleware:
    """Reject cross-origin state-changing HTTP requests and cap /deploy/export body size."""

    def __init__(self, asgi_app):
        self.app = asgi_app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = scope.get("method", "").upper()
        headers = {
            k.decode("latin-1").lower(): v.decode("latin-1")
            for k, v in scope.get("headers", ())
        }

        if method in _STATE_CHANGING_METHODS and "origin" in headers:
            if not _origin_allowed(headers["origin"]):
                resp = JSONResponse(status_code=403, content={"detail": "Origin not allowed."})
                await resp(scope, receive, send)
                return

        path = scope.get("path", "").rstrip("/")
        if method == "POST" and path == "/deploy/export":
            raw_length = headers.get("content-length")
            if raw_length is not None:
                try:
                    declared_length = int(raw_length)
                except ValueError:
                    resp = JSONResponse(status_code=400, content={"detail": "Invalid Content-Length header."})
                    await resp(scope, receive, send)
                    return
                if declared_length < 0:
                    resp = JSONResponse(status_code=400, content={"detail": "Invalid Content-Length header."})
                    await resp(scope, receive, send)
                    return
                if declared_length > DEPLOY_EXPORT_MAX_BODY_BYTES:
                    resp = JSONResponse(
                        status_code=413,
                        content={"detail": "Deployment export request body exceeds the 25 MB limit."},
                    )
                    await resp(scope, receive, send)
                    return

            chunks: list[bytes] = []
            total = 0
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                total += len(chunk)
                if total > DEPLOY_EXPORT_MAX_BODY_BYTES:
                    resp = JSONResponse(
                        status_code=413,
                        content={"detail": "Deployment export request body exceeds the 25 MB limit."},
                    )
                    await resp(scope, receive, send)
                    return
                chunks.append(chunk)
                if not message.get("more_body", False):
                    break

            body = b"".join(chunks)
            delivered = False

            async def replay_receive():
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()

            await self.app(scope, replay_receive, send)
            return

        await self.app(scope, receive, send)


app.add_middleware(_OriginAndBodyLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=("*" not in _allowed_origins),
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "X-AgentSphere-Export-Files"],
)


class AgentUpdate(BaseModel):
    system_prompt: str = Field(min_length=1)
    model: str = Field(min_length=1)
    temperature: float = Field(ge=0, le=2)
    tools: list[str] = Field(default_factory=list)


def _database_pool() -> AsyncConnectionPool:
    pool = getattr(app.state, "agentsphere_pool", None)
    if pool is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")
    return pool


@app.get("/")
@app.get("/health")
async def health():
    """Liveness/readiness probe: reports whether the database pool, the
    compiled graph, each MCP server and which LLM providers have keys.
    Never calls a model."""
    pool = getattr(app.state, "agentsphere_pool", None)
    graph = getattr(app.state, "agentsphere_graph", None)
    providers = provider_status()
    return {
        "service": "agentsphere",
        "version": APP_VERSION,
        "status": "ok" if pool is not None and graph is not None else "starting",
        "database": pool is not None,
        "graph": graph is not None,
        "agents": sorted(AGENT_REGISTRY),
        "mcp_servers": dict(get_mcp().status),
        "providers": providers,
        "search": search_backends(),
        "llm_ready": any(p["configured"] for p in providers.values()),
    }


class WorkspaceName(BaseModel):
    name: str = Field(min_length=1, max_length=80)


@app.put("/workspace/{workspace_id}/name")
async def set_workspace_name(workspace_id: str, payload: WorkspaceName):
    _validate_workspace_id(workspace_id)
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name cannot be empty.")
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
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


@app.get("/workspace/{workspace_id}/name")
async def get_workspace_name(workspace_id: str):
    _validate_workspace_id(workspace_id)
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT name FROM workspace_meta WHERE workspace_id = %s",
                (workspace_id,),
            )
            row = await cur.fetchone()
    return {"workspace_id": workspace_id, "name": row["name"] if row else None}


def _escape_like(term: str) -> str:
    """Escape SQL LIKE/ILIKE wildcard characters using backslash."""
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


@app.get("/logs")
async def global_logs(
    page: int = Query(1, ge=1),
    page_size: int = Query(25, ge=1, le=100),
    search: str = Query("", max_length=200),
):
    """Return durable agent telemetry with stable pagination and search."""
    pool = _database_pool()
    term = search.strip()
    where = ""
    params: list = []
    if term:
        where = r"""WHERE agent_name ILIKE %s ESCAPE '\'
                   OR agent_type ILIKE %s ESCAPE '\'
                   OR COALESCE(workspace_id, '') ILIKE %s ESCAPE '\'
                   OR COALESCE(thread_id, '') ILIKE %s ESCAPE '\'
                   OR COALESCE(model, '') ILIKE %s ESCAPE '\'
                   OR COALESCE(error, '') ILIKE %s ESCAPE '\'
                   OR metadata::text ILIKE %s ESCAPE '\'"""
        params = [f"%{_escape_like(term)}%"] * 7
    offset = (page - 1) * page_size
    try:
        async with pool.connection() as conn:
            async with conn.transaction():
                await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"SELECT COUNT(*) AS count FROM agent_telemetry {where}", params
                    )
                    total = (await cur.fetchone())["count"]
                    await cur.execute(
                        f"""SELECT id, occurred_at, agent_name, agent_type, workspace_id,
                                   thread_id, success, latency_ms, tokens, error, model, metadata
                            FROM agent_telemetry {where}
                            ORDER BY occurred_at DESC, id DESC
                            LIMIT %s OFFSET %s""",
                        params + [page_size, offset],
                    )
                    items = [dict(row) for row in await cur.fetchall()]
        return {
            "items": items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "pages": (total + page_size - 1) // page_size,
        }
    except Exception:
        print(f"Failed to load telemetry logs: {traceback.format_exc()}")
        raise HTTPException(status_code=500, detail="Failed to load logs. Check server logs for details.") from None


@app.get("/workspaces")
async def list_workspaces():
    """List the sessions persisted by LangGraph's Postgres checkpointer."""
    pool = _database_pool()
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT COALESCE(cp.thread_id, m.workspace_id) AS thread_id,
                           m.name AS name,
                           COALESCE(cp.created_at, m.created_at) AS created_at,
                           COALESCE(cp.tokens, 0) AS tokens,
                           COALESCE(cp.completed, FALSE) AS completed,
                           COALESCE(cp.status, 'in_progress') AS status
                    FROM (
                        SELECT first_ts.thread_id,
                               first_ts.created_at,
                               CASE
                                   WHEN COALESCE(latest.checkpoint->'channel_values'->>'total_tokens', '') ~ '^[0-9]+$'
                                   THEN (latest.checkpoint->'channel_values'->>'total_tokens')::bigint
                                   ELSE 0
                               END AS tokens,
                               COALESCE(latest.checkpoint->'channel_values'->>'final_artifact', '') <> '' AS completed,
                               CASE
                                   WHEN COALESCE(latest.checkpoint->'channel_values'->>'final_artifact', '') <> ''
                                       THEN 'completed'
                                   WHEN jsonb_typeof(latest.checkpoint->'channel_values'->'event_logs') = 'array'
                                        AND latest.checkpoint->'channel_values'->'event_logs'->>-1 = 'Run stopped by user.'
                                       THEN 'cancelled'
                                   ELSE 'in_progress'
                               END AS status
                        FROM (
                            SELECT thread_id,
                                   MIN(CASE WHEN checkpoint->>'ts' IS NOT NULL
                                            THEN (checkpoint->>'ts')::timestamptz END) AS created_at
                            FROM checkpoints
                            WHERE checkpoint_ns = ''
                            GROUP BY thread_id
                        ) first_ts
                        JOIN LATERAL (
                            SELECT checkpoint
                            FROM checkpoints
                            WHERE thread_id = first_ts.thread_id
                              AND checkpoint_ns = ''
                            ORDER BY checkpoint_id DESC
                            LIMIT 1
                        ) latest ON TRUE
                    ) cp
                    FULL OUTER JOIN workspace_meta m ON m.workspace_id = cp.thread_id
                    ORDER BY created_at DESC NULLS LAST
                    """
                )
                rows = await cur.fetchall()
        return {"workspaces": [dict(row) for row in rows]}
    except Exception:
        print(f"Failed to load workspaces: {traceback.format_exc()}")
        raise HTTPException(status_code=500, detail="Failed to load workspaces. Check server logs for details.") from None


@app.post("/workspace/{workspace_id}/duplicate")
async def duplicate_workspace(workspace_id: str):
    """Copy all checkpoint rows and memory notes for a session into a new session id."""
    _validate_workspace_id(workspace_id)
    pool = _database_pool()
    new_id = f"ws_{uuid4()}"
    try:
        async with pool.connection() as conn:
            async with conn.transaction():
                await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                async with conn.cursor() as cur:
                    # A workspace exists once it has run (checkpoints) or been named
                    # (workspace_meta); a freshly named one has no checkpoints yet.
                    await cur.execute(
                        """SELECT EXISTS (SELECT 1 FROM checkpoints WHERE thread_id = %s)
                               OR EXISTS (SELECT 1 FROM workspace_meta WHERE workspace_id = %s) AS found""",
                        (workspace_id, workspace_id),
                    )
                    if not (await cur.fetchone())["found"]:
                        raise HTTPException(status_code=404, detail="Workspace not found.")
                    await cur.execute(
                        """
                        INSERT INTO checkpoints
                            (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
                        SELECT %s, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type,
                               CASE
                                   WHEN checkpoint ? 'channel_values'
                                        AND jsonb_typeof(checkpoint->'channel_values') = 'object'
                                        AND checkpoint->'channel_values' ? 'workspace_id'
                                   THEN jsonb_set(checkpoint, '{channel_values,workspace_id}', to_jsonb(%s::text), false)
                                   ELSE checkpoint
                               END,
                               metadata
                        FROM checkpoints WHERE thread_id = %s
                        """,
                        (new_id, new_id, workspace_id),
                    )
                    await cur.execute(
                        """
                        INSERT INTO checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
                        SELECT %s, checkpoint_ns, channel, version, type, blob
                        FROM checkpoint_blobs WHERE thread_id = %s
                        """,
                        (new_id, workspace_id),
                    )
                    await cur.execute(
                        """
                        INSERT INTO checkpoint_writes
                            (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, blob)
                        SELECT %s, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, blob
                        FROM checkpoint_writes WHERE thread_id = %s
                        """,
                        (new_id, workspace_id),
                    )
                    await cur.execute(
                        """
                        INSERT INTO workspace_meta (workspace_id, name)
                        SELECT %s, name || ' (copy)'
                        FROM workspace_meta WHERE workspace_id = %s
                        ON CONFLICT (workspace_id) DO NOTHING
                        """,
                        (new_id, workspace_id),
                    )
                await copy_memory_notes(conn, workspace_id, new_id)
    except HTTPException:
        raise
    except Exception:
        print(f"Failed to duplicate workspace {workspace_id}: {traceback.format_exc()}")
        raise HTTPException(
            status_code=500,
            detail="Failed to duplicate workspace. Check server logs for details.",
        ) from None
    return {"workspace_id": new_id, "source_workspace_id": workspace_id}


class DeploymentFile(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    content: str = Field(max_length=5_000_000)


class DeploymentRequest(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=200)
    destination: str = Field(min_length=1, max_length=80)
    files: list[DeploymentFile] = Field(min_length=1, max_length=500)


_s3_client = None
_s3_client_key = None
_s3_client_lock = threading.Lock()


def _upload_to_s3(
    bucket: str,
    object_key: str,
    zip_bytes: bytes,
    destination: str,
    file_count: int,
) -> None:
    import boto3

    global _s3_client, _s3_client_key
    key = (
        boto3.client,
        os.getenv("AWS_REGION"),
        os.getenv("AWS_DEFAULT_REGION"),
        os.getenv("AWS_ENDPOINT_URL"),
    )
    with _s3_client_lock:
        if _s3_client is None or _s3_client_key != key:
            _s3_client = boto3.client("s3")
            _s3_client_key = key
        client = _s3_client
    client.put_object(
        Bucket=bucket,
        Key=object_key,
        Body=zip_bytes,
        ContentType="application/zip",
        Metadata={"destination": destination, "file-count": str(file_count)},
    )


def _safe_artifact_path(path: str) -> str:
    """Normalize a generated path and reject zip-slip, control chars, and invalid segments."""
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        raise ValueError(f"Invalid artifact path: {path!r}")
    normalized = path.replace("\\", "/")
    stripped = normalized.strip()
    if not stripped or stripped.startswith("/") or re.match(r"^[A-Za-z]:", stripped):
        raise ValueError(f"Invalid artifact path: {path!r}")
    parts: list[str] = []
    for part in normalized.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise ValueError(f"Artifact path escapes the package root: {path!r}")
        if part.endswith((" ", ".")):
            raise ValueError(f"Invalid artifact path segment: {path!r}")
        parts.append(part)
    if not parts:
        raise ValueError(f"Invalid artifact path: {path!r}")
    return "/".join(parts)


def _build_deployment_zip(files: list[DeploymentFile]) -> tuple[bytes, list[str]]:
    seen: set[str] = set()
    total_size = 0
    safe_files: list[tuple[str, bytes]] = []
    for item in files:
        data = item.content.encode("utf-8")
        if len(data) > 5_000_000:
            raise HTTPException(status_code=413, detail=f"Artifact file is too large: {item.path}")
        total_size += len(data)
        if total_size > 20_000_000:
            raise HTTPException(status_code=413, detail="Selected artifact exceeds the 20 MB package limit.")
        try:
            path = _safe_artifact_path(item.path)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        folded = path.lower()
        if folded in seen:
            raise HTTPException(status_code=400, detail=f"Duplicate artifact path: {path}")
        seen.add(folded)
        safe_files.append((path, data))
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, data in safe_files:
            archive.writestr(path, data)
    return output.getvalue(), [path for path, _ in safe_files]


@app.post("/deploy/export")
async def deploy_export(payload: DeploymentRequest):
    """Validate and package selected files, uploading to S3 when configured.

    Without S3 configuration the zip is returned directly, which keeps local
    development and browser downloads safe without writing generated artifacts
    to the server filesystem.
    """
    _validate_workspace_id(payload.workspace_id)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", payload.destination):
        raise HTTPException(status_code=400, detail="Destination must contain only letters, numbers, '_' or '-'.")
    zip_bytes, paths = await asyncio.to_thread(_build_deployment_zip, payload.files)
    bucket = os.getenv("AWS_S3_BUCKET")
    key_prefix = os.getenv("AWS_S3_PREFIX", "agentsphere/exports").strip("/")
    object_key = (
        f"{key_prefix}/{payload.workspace_id}/{payload.destination}.zip"
        if key_prefix
        else f"{payload.workspace_id}/{payload.destination}.zip"
    )

    if bucket:
        try:
            await asyncio.to_thread(
                _upload_to_s3, bucket, object_key, zip_bytes, payload.destination, len(paths)
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail="S3 is configured but boto3 is not installed on the backend.",
            ) from exc
        except Exception:
            print(f"S3 upload failed for s3://{bucket}/{object_key}: {traceback.format_exc()}")
            raise HTTPException(
                status_code=502,
                detail="S3 upload failed. Check server logs for details.",
            ) from None
        return {"mode": "s3", "bucket": bucket, "key": object_key, "files": paths}

    response = StreamingResponse(
        io.BytesIO(zip_bytes),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="agentsphere-{payload.destination}.zip"',
            "X-AgentSphere-Export-Files": str(len(paths)),
        },
    )
    return response


@app.get("/agents")
async def list_agents():
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT id, system_prompt, model, temperature, tools, enabled, updated_at
                FROM agent_registry WHERE enabled = TRUE ORDER BY id
                """
            )
            return {"agents": [dict(row) for row in await cur.fetchall()]}


@app.put("/agents/{agent_id}")
async def update_agent(agent_id: str, payload: AgentUpdate):
    pool = _database_pool()
    system_prompt = payload.system_prompt.strip()
    if not system_prompt:
        raise HTTPException(status_code=400, detail="System prompt cannot be empty.")

    # Groq and Gemini are the providers. Reject anything else up front rather
    # than saving a model that would be swapped silently at run time.
    model = normalize_model(payload.model)
    if model is None or is_legacy_openai_model(parse_model(model)):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported model {payload.model!r}: AgentSphere runs on Groq and Gemini. "
                "Use 'groq:<model id>' or 'gemini:<model id>', for example "
                "'groq:llama-3.3-70b-versatile' or 'gemini:gemini-flash-latest'."
            ),
        )

    # Deduplicate tool grants while preserving order.
    tools = list(dict.fromkeys(payload.tools))

    # Only allow tools that are actually exposed by a connected MCP server.
    unknown = [t for t in tools if get_mcp().get(t) is None]
    if unknown:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown or disconnected MCP tools: {unknown}",
        )

    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                UPDATE agent_registry
                SET system_prompt = %s, model = %s, temperature = %s,
                    tools = %s::jsonb, updated_at = NOW()
                WHERE id = %s AND enabled = TRUE
                RETURNING id, system_prompt, model, temperature, tools, enabled, updated_at
                """,
                (system_prompt, model, payload.temperature,
                 json.dumps(tools), agent_id),
            )
            row = await cur.fetchone()
            if row is None:
                raise HTTPException(status_code=404, detail="Agent not found.")
            return dict(row)


# ---------------------------------------------------------------------------
# MCP servers
# ---------------------------------------------------------------------------
class McpServerIn(BaseModel):
    # No underscores: "__" is the separator in qualified tool names.
    name: str = Field(pattern=r"^[a-z][a-z0-9]*$", max_length=40)
    transport: Literal["stdio", "http"]
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    url: str | None = None
    env_vars: list[str] = Field(default_factory=list)   # NAMES of env vars, not values
    auth_env: str | None = None                          # NAME of env var holding a bearer token
    enabled: bool = True


@app.get("/mcp/servers")
async def list_mcp_servers():
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute("SELECT * FROM mcp_servers ORDER BY name")
            rows = [dict(r) for r in await cur.fetchall()]
    mcp = get_mcp()
    for r in rows:
        r["status"] = mcp.status.get(
            r["name"], "disabled" if not r["enabled"] else "disconnected"
        )
    return {"servers": rows}


@app.post("/mcp/servers")
async def upsert_mcp_server(payload: McpServerIn):
    if payload.transport == "stdio":
        if not payload.command:
            raise HTTPException(status_code=400, detail="stdio servers need a command.")
        command = payload.command
        args = list(payload.args)
        env_vars = list(payload.env_vars)
        url = None
        auth_env = None
    else:
        if not payload.url:
            raise HTTPException(status_code=400, detail="http servers need a url.")
        command = None
        args = []
        env_vars = []
        url = payload.url
        auth_env = payload.auth_env

    cfg = {
        "name": payload.name,
        "transport": payload.transport,
        "command": command,
        "args": args,
        "url": url,
        "env_vars": env_vars,
        "auth_env": auth_env,
        "enabled": payload.enabled,
    }
    try:
        validate_mcp_server_config(cfg)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                INSERT INTO mcp_servers
                    (name, transport, command, args, url, env_vars, auth_env, enabled)
                VALUES (%s, %s, %s, %s::jsonb, %s, %s::jsonb, %s, %s)
                ON CONFLICT (name) DO UPDATE SET
                    transport = EXCLUDED.transport,
                    command = EXCLUDED.command,
                    args = EXCLUDED.args,
                    url = EXCLUDED.url,
                    env_vars = EXCLUDED.env_vars,
                    auth_env = EXCLUDED.auth_env,
                    enabled = EXCLUDED.enabled,
                    updated_at = NOW()
                RETURNING *
                """,
                (payload.name, payload.transport, command,
                 json.dumps(args), url,
                 json.dumps(env_vars), auth_env, payload.enabled),
            )
            row = dict(await cur.fetchone())

    mcp = get_mcp()
    if payload.enabled:
        await mcp.connect(row)
    else:
        await mcp.disconnect(payload.name)
    row["status"] = mcp.status.get(payload.name, "disabled")
    return row


@app.delete("/mcp/servers/{name}")
async def delete_mcp_server(name: str):
    pool = _database_pool()
    prefix = f"{name}__"
    async with pool.connection() as conn:
        async with conn.transaction():
            async with conn.cursor() as cur:
                await cur.execute(
                    "DELETE FROM mcp_servers WHERE name = %s RETURNING name",
                    (name,),
                )
                if await cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Server not found.")
                await cur.execute(
                    """
                    UPDATE agent_registry
                    SET tools = COALESCE(
                        (SELECT jsonb_agg(elem ORDER BY ord)
                         FROM jsonb_array_elements_text(tools) WITH ORDINALITY AS t(elem, ord)
                         WHERE NOT starts_with(elem, %s)),
                        '[]'::jsonb
                    ),
                    updated_at = NOW()
                    WHERE EXISTS (
                        SELECT 1 FROM jsonb_array_elements_text(tools) AS t(elem)
                        WHERE starts_with(elem, %s)
                    )
                    """,
                    (prefix, prefix),
                )
    await get_mcp().disconnect(name)
    return {"status": "deleted", "name": name}


@app.post("/mcp/servers/{name}/reconnect")
async def reconnect_mcp_server(name: str):
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute("SELECT * FROM mcp_servers WHERE name = %s", (name,))
            row = await cur.fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Server not found.")
    if not row["enabled"]:
        raise HTTPException(status_code=409, detail="Server is disabled. Enable it before reconnecting.")
    cfg = dict(row)
    try:
        validate_mcp_server_config(cfg)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await get_mcp().connect(cfg)
    return {"name": name, "status": get_mcp().status.get(name, "unknown")}


@app.get("/mcp/tools")
async def list_mcp_tools():
    return {
        "tools": [
            {
                "name": t.qualified_name,
                "server": t.server,
                "description": t.description,
                "read_only": t.read_only,
            }
            for t in get_mcp().list_tools()
        ]
    }


@app.delete("/workspace/{workspace_id}")
async def delete_workspace(workspace_id: str):
    """Permanently delete all LangGraph checkpoint data for one workspace."""
    _validate_workspace_id(workspace_id)
    pool = _database_pool()

    async with _workspace_lock(workspace_id):
        await runs.cancel(workspace_id)   # stop a run in flight first
        ch = runs.get(workspace_id)
        if ch is not None:
            ch.clear_replay()

        try:
            # Delete explicitly through the shared pool so the request uses the
            # same healthy/reconnecting connection path as the other workspace
            # endpoints. The checkpointer's internal connection can be stale after
            # a Neon suspend and may make an otherwise valid delete appear broken.
            async with pool.connection() as conn:
                async with conn.transaction():
                    async with conn.cursor() as cur:
                        for table in (
                            "checkpoint_writes",
                            "checkpoint_blobs",
                            "checkpoints",
                        ):
                            await cur.execute(
                                f"DELETE FROM {table} WHERE thread_id = %s",
                                (workspace_id,),
                            )
                        await cur.execute(
                            "DELETE FROM agent_telemetry WHERE workspace_id = %s OR thread_id = %s",
                            (workspace_id, workspace_id),
                        )
                        await cur.execute(
                            "DELETE FROM workspace_meta WHERE workspace_id = %s",
                            (workspace_id,),
                        )
                        # memory_archivist stores uploaded file text here; the table
                        # only exists once that agent has run.
                        await cur.execute("SELECT to_regclass('agentsphere_memory_notes') AS t")
                        if (await cur.fetchone())["t"] is not None:
                            await cur.execute(
                                "DELETE FROM agentsphere_memory_notes WHERE workspace_id = %s",
                                (workspace_id,),
                            )
        except Exception:
            print(f"Failed to delete workspace {workspace_id}: {traceback.format_exc()}")
            raise HTTPException(
                status_code=500,
                detail="Failed to delete workspace. Check server logs for details.",
            ) from None
        runs.release(workspace_id)

    return {"status": "deleted", "workspace_id": workspace_id}


def _depth_occurrences_from_plan(plan: list) -> dict[str, list[int]]:
    """Map each specialist name to its ordered list of 1-indexed planned depths."""
    occurrences: dict[str, list[int]] = {}
    for i, step in enumerate(plan or []):
        if isinstance(step, list):
            for name in step:
                occurrences.setdefault(name, []).append(i + 1)
        elif isinstance(step, str):
            occurrences.setdefault(step, []).append(i + 1)
    return occurrences


def _depths_from_plan(plan: list) -> dict:
    """Maps each specialist name to the 1-indexed depth (batch position) it
    ran at, using the orchestrator's original execution_plan — which records
    each step exactly as planned (including which steps were grouped into a
    parallel sub-list), and is never mutated after the orchestrator sets it
    (unlike execution_queue, which router_node pops down to empty).

    This is what lets rehydration reconstruct the *true* fan-out/sequential
    shape of a completed run instead of guessing: previously the timeline
    either lumped every specialist into one row (looks like "all parallel",
    wrong for sequential runs) or spread them one-per-row (looks like "all
    sequential", wrong for parallel runs) — neither reflected what actually
    happened.
    """
    return {name: depths[0] for name, depths in _depth_occurrences_from_plan(plan).items()}


def _node_kind(node_id: str) -> str:
    if node_id == "orchestrator":
        return "orchestrator"
    if node_id == "merger":
        return "merger"
    return "specialist"


def _graph_hitl_nodes(graph) -> set[str]:
    if graph is None:
        return set(HITL_NODES)
    nodes = getattr(graph, "interrupt_before_nodes", None)
    if nodes is None:
        return set(HITL_NODES)
    return set(nodes)


def _derive_depth_from_plan(plan: list, remaining_queue: list) -> int:
    if not plan:
        return 1
    return max(1, len(plan) - len(remaining_queue or []))


def _active_elapsed_ms(run_state: dict) -> int:
    total = time.perf_counter() - run_state.get("run_start", time.perf_counter())
    paused = float(run_state.get("paused_duration", 0.0))
    paused_at = run_state.get("pause_started_at")
    if paused_at is not None:
        paused += max(0.0, time.perf_counter() - paused_at)
    return max(0, int((total - paused) * 1000))


async def _aget_state_with_retry(graph, run_config, workspace_id: str):
    try:
        return await graph.aget_state(run_config)
    except psycopg.OperationalError:
        print(f"Workspace {workspace_id}: stale DB connection while loading state, retrying once.")
        return await graph.aget_state(run_config)


def _tool_interrupts(snapshot) -> dict:
    """Map node name -> payload of a tool-approval interrupt() raised inside
    that node. Empty when the pause is a plain node-level HITL pause."""
    out = {}
    for task in getattr(snapshot, "tasks", None) or []:
        for it in getattr(task, "interrupts", None) or []:
            out[task.name] = it.value
    return out


def _has_pending_approval(snapshot, graph=None) -> bool:
    """True only when the checkpoint is paused for a human decision. A run that
    crashed (task has an error) is NOT pending, so the user can start over."""
    if snapshot is None:
        return False
    tasks = list(getattr(snapshot, "tasks", None) or [])
    if any(getattr(t, "error", None) for t in tasks):
        return False
    if any(getattr(t, "interrupts", None) for t in tasks):
        return True
    return bool(set(snapshot.next or []) & _graph_hitl_nodes(graph))


def _build_tool_resume(snapshot, approved: bool):
    """Resume value for tool approvals, carrying each interrupt's fingerprint
    so core.common can confirm the tool call didn't change. When several
    parallel agents are asking at once, answer each interrupt by id."""
    entries = []
    for task in (getattr(snapshot, "tasks", None) or []):
        for it in (getattr(task, "interrupts", None) or []):
            val = it.value if isinstance(getattr(it, "value", None), dict) else {}
            payload: dict = {"approved": approved}
            if val.get("fingerprint") is not None:
                payload["fingerprint"] = val["fingerprint"]
            entries.append((getattr(it, "id", None), payload))
    if len(entries) > 1 and all(i for i, _ in entries):
        return Command(resume={i: p for i, p in entries})
    if entries:
        return Command(resume=entries[0][1])
    return Command(resume={"approved": approved})


def _gated_nodes(graph, snapshot, tool_details: dict) -> set[str]:
    """Nodes in a paused step that actually need a decision. A gated agent
    pauses its whole parallel step, so the others are only waiting."""
    pending = set(snapshot.next or [])
    gated = set(tool_details) | (pending & _graph_hitl_nodes(graph))
    return gated or pending


def _pending_update(node: str, gated: bool, tool_info: dict | None) -> dict:
    if tool_info:
        log = (f"{_title(node)} Agent: wants to run tool {tool_info.get('tool')} "
               f"with {json.dumps(tool_info.get('arguments'))[:300]}. Awaiting approval.")
    elif gated:
        log = f"{_title(node)} Agent: Awaiting approval before execution."
    else:
        log = f"{_title(node)} Agent: Waiting for the approval in this parallel step."
    return {"type": "NODE_UPDATE", "node": node, "status": "pending",
            "owner": "Reviewer" if gated else None, "gated": gated, "log": log,
            "tool": tool_info or None}


async def _workspace_state_payload(graph, workspace_id: str) -> dict:
    run_config = {"configurable": {"thread_id": workspace_id}}
    state_snapshot = await _aget_state_with_retry(graph, run_config, workspace_id)

    vals = (state_snapshot.values if state_snapshot else {}) or {}
    sp_names = vals.get("specialist_name", [])
    if isinstance(sp_names, str):
        sp_names = [s.strip() for s in sp_names.split(",") if s.strip()]

    plan = vals.get("execution_plan") or vals.get("execution_queue") or []
    depth_occurrences = _depth_occurrences_from_plan(plan)
    tasks = list(getattr(state_snapshot, "tasks", None) or []) if state_snapshot else []
    errored_tasks = {t.name: str(t.error) for t in tasks if getattr(t, "error", None)}

    is_pending = _has_pending_approval(state_snapshot, graph)
    pending_nodes = list(state_snapshot.next or []) if is_pending else []
    tool_details = _tool_interrupts(state_snapshot) if is_pending else {}
    gated = _gated_nodes(graph, state_snapshot, tool_details) if is_pending else set()

    meta_occurrences: dict[str, list[dict]] = {}
    for m in vals.get("agent_meta") or []:
        if isinstance(m, dict) and m.get("agent"):
            meta_occurrences.setdefault(m["agent"], []).append(m)

    timeline = []
    if vals.get("orchestrator_reasoning") or plan:
        timeline.append({
            "id": "orchestrator",
            "label": "Orchestrator",
            "kind": "orchestrator",
            "status": "error" if "orchestrator" in errored_tasks else "completed",
            "depth": 0,
            "model": vals.get("orchestrator_model", ""),
            **({"error": errored_tasks["orchestrator"]} if "orchestrator" in errored_tasks else {}),
        })

    seen_count: dict[str, int] = {}
    meta_index: dict[str, int] = {}
    outputs = vals.get("specialist_output") or []
    for i, sp in enumerate(sp_names):
        occ = seen_count.get(sp, 0)
        seen_count[sp] = occ + 1
        planned_depths = depth_occurrences.get(sp, [])
        depth = planned_depths[occ] if occ < len(planned_depths) else (planned_depths[-1] if planned_depths else i + 1)
        skipped = i < len(outputs) and str(outputs[i]).startswith("[Skipped")
        if skipped:
            meta = {}
        else:
            m_list = meta_occurrences.get(sp, [])
            m_idx = meta_index.get(sp, 0)
            meta = m_list[m_idx] if m_idx < len(m_list) else {}
            meta_index[sp] = m_idx + 1
        timeline.append({
            "id": sp,
            "label": _title(sp),
            "kind": _node_kind(sp),
            "status": "error" if skipped else "completed",
            "owner": None,
            "gated": False,
            "depth": depth,
            "model": meta.get("model", ""),
            "sources": meta.get("sources", []),
            "latency_ms": meta.get("latency_ms", 0),
        })

    for node_id, err_msg in errored_tasks.items():
        if node_id == "orchestrator" and any(n["id"] == "orchestrator" for n in timeline):
            continue
        if node_id == "merger":
            max_sp_depth = max((n["depth"] for n in timeline if n["id"] != "orchestrator"), default=0)
            depth = max_sp_depth + 1
        else:
            occ = seen_count.get(node_id, 0)
            seen_count[node_id] = occ + 1
            planned_depths = depth_occurrences.get(node_id, [])
            depth = planned_depths[occ] if occ < len(planned_depths) else (planned_depths[-1] if planned_depths else len(plan) or 1)
        timeline.append({
            "id": node_id,
            "label": _title(node_id),
            "kind": _node_kind(node_id),
            "status": "error",
            "owner": None,
            "gated": False,
            "depth": depth,
            "error": err_msg,
        })

    if pending_nodes:
        for pending_node in pending_nodes:
            occ = seen_count.get(pending_node, 0)
            seen_count[pending_node] = occ + 1
            planned_depths = depth_occurrences.get(pending_node, [])
            depth = (
                planned_depths[occ]
                if occ < len(planned_depths)
                else (planned_depths[-1] if planned_depths else (len(plan) or 1))
            )
            entry = {
                "id": pending_node,
                "label": _title(pending_node),
                "kind": _node_kind(pending_node),
                "status": "pending",
                "owner": "Reviewer" if pending_node in gated else None,
                "gated": pending_node in gated,
                "depth": depth,
            }
            if pending_node in tool_details:
                entry["tool"] = tool_details[pending_node]
            timeline.append(entry)
    elif vals.get("final_artifact") and "merger" not in errored_tasks:
        max_specialist_depth = max(
            (n["depth"] for n in timeline if n["id"] != "orchestrator"),
            default=0,
        )
        timeline.append({
            "id": "merger",
            "label": "Merger",
            "kind": "merger",
            "status": "completed",
            "depth": max_specialist_depth + 1,
        })

    return {
        "type": "REHYDRATE_STATE",
        "ts": now_ms(),
        "timeline": timeline,
        # Only gated nodes ask for approval; their parallel siblings just wait.
        "pending_approval_nodes": [n for n in pending_nodes if n in gated],
        "pending_tool_approvals": tool_details,
        "values": {
            "execution_plan": plan,
            "final_artifact": vals.get("final_artifact", ""),
            "specialist_name": vals.get("specialist_name", []),
            "specialist_output": vals.get("specialist_output", []),
            "tokens": vals.get("total_tokens", 0),
            "latency_ms": vals.get("total_latency", 0),
            "agent_meta": vals.get("agent_meta", []),
        },
    }


@app.get("/workspace/{workspace_id}/state")
async def workspace_state(workspace_id: str):
    """Return the latest checkpoint state before the live socket connects."""
    _validate_workspace_id(workspace_id)
    graph = getattr(app.state, "agentsphere_graph", None)
    if graph is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")

    try:
        return await _workspace_state_payload(graph, workspace_id)
    except Exception:
        print(f"Failed to load workspace {workspace_id}: {traceback.format_exc()}")
        raise HTTPException(
            status_code=500,
            detail="Failed to load workspace state. Check server logs for details.",
        ) from None


def _title(node: str) -> str:
    return node.replace("_", " ").title()


def _custom_to_message(node: str, payload: dict) -> dict | None:
    """Translate a node's live event (core.events) into a socket message."""
    kind = payload.get("kind")
    if kind == "delta":
        return {"type": "NODE_STREAM", "node": node, "delta": payload.get("text", "")}
    if kind == "reset":
        return {"type": "NODE_STREAM", "node": node, "reset": True, "reason": payload.get("reason", "")}
    if kind in ("activity", "sources"):
        msg = {"type": "NODE_ACTIVITY", "node": node}
        msg.update({k: v for k, v in payload.items() if k not in ("kind", "node")})
        if kind == "sources":
            msg["phase"] = "sources"
        return msg
    return None


async def _run_graph(ch, graph, run_config, stream_input, *, resume: bool) -> None:
    """Execute (or resume) the graph for one workspace and publish everything
    that happens to the workspace's channel."""
    publish = ch.publish
    run_state = ch.state
    run_state.setdefault("paused_duration", 0.0)
    run_state.setdefault("pause_started_at", None)
    run_state.setdefault("execution_plan", [])

    async def consume(stream) -> None:
        async for mode, payload in stream:
            if mode == "custom":
                if isinstance(payload, dict) and payload.get("node"):
                    msg = _custom_to_message(payload["node"], payload)
                    if msg:
                        await publish(msg)
                continue
            if not isinstance(payload, dict):
                continue
            # When resuming a parallel superstep, LangGraph replays already-completed
            # sibling outputs tagged with __metadata__.cached=True.
            if (payload.get("__metadata__") or {}).get("cached"):
                continue
            for node_name, node_state in payload.items():
                # Skip LangGraph internal keys ("__interrupt__", "__metadata__", ...).
                if node_name.startswith("__"):
                    continue
                node_state = node_state or {}
                run_state["current_node"] = node_name

                if node_name == "orchestrator":
                    queue = node_state.get("execution_queue", [])
                    plan = list(node_state.get("execution_plan", queue) or [])
                    run_state["execution_plan"] = plan
                    run_state["current_depth"] = 1
                    await publish({
                        "type": "NODE_UPDATE",
                        "node": "orchestrator",
                        "status": "completed",
                        "log": f"Orchestrator Agent: Planned sequence {queue}.",
                        "reasoning": node_state.get("orchestrator_reasoning", ""),
                        "execution_queue": queue,
                        "execution_plan": plan,
                        "model": node_state.get("orchestrator_model", ""),
                    })

                elif node_name == "router":
                    next_agent = node_state.get("next_agent")
                    plan = run_state.get("execution_plan") or []
                    remaining_queue = node_state.get("execution_queue", [])
                    if next_agent and next_agent != "merger":
                        depth = (
                            _derive_depth_from_plan(plan, remaining_queue)
                            if plan
                            else run_state["current_depth"]
                        )
                        run_state["current_depth"] = depth
                        agents = next_agent if isinstance(next_agent, list) else [next_agent]
                        for agent in agents:
                            await publish({
                                "type": "NODE_UPDATE",
                                "node": agent,
                                "status": "running",
                                "log": f"{_title(agent)} Agent: "
                                       + ("Working in parallel..." if len(agents) > 1 else "Working..."),
                                "depth": depth,
                            })
                        if not plan:
                            run_state["current_depth"] += 1
                    elif next_agent == "merger":
                        depth = len(plan) + 1 if plan else run_state["current_depth"]
                        run_state["current_depth"] = depth
                        await publish({
                            "type": "NODE_UPDATE",
                            "node": "merger",
                            "status": "running",
                            "log": "Merger Agent: Formatting final artifact...",
                            "depth": depth,
                        })

                elif node_name in AGENT_REGISTRY:
                    artifact = (node_state.get("specialist_output") or [""])[-1]
                    meta = (node_state.get("agent_meta") or [{}])[-1] or {}
                    run_state["collected_names"].append(node_name)
                    run_state["collected_outputs"].append(artifact)
                    await publish({
                        "type": "NODE_UPDATE",
                        "node": node_name,
                        "status": "completed",
                        "log": f"{_title(node_name)} Agent: Done. Returning to router.",
                        "artifact": artifact,
                        "tool_calls": node_state.get("tool_calls", []),
                        "model": meta.get("model", ""),
                        "sources": meta.get("sources", []),
                        "tokens": meta.get("tokens", 0),
                        "latency_ms": meta.get("latency_ms", 0),
                    })

                elif node_name == "merger":
                    wall_latency_ms = _active_elapsed_ms(run_state)
                    # The update holds only the merger's own delta; authoritative
                    # run totals and specialist lists live in the checkpoint.
                    totals = (await _aget_state_with_retry(graph, run_config, ch.workspace_id)).values or {}
                    await publish({
                        "type": "NODE_UPDATE",
                        "node": "merger",
                        "status": "completed",
                        "log": "Workflow complete.",
                        "artifact": node_state.get("final_artifact", ""),
                        "specialist_output": list(totals.get("specialist_output") or run_state["collected_outputs"]),
                        "specialist_name": list(totals.get("specialist_name") or run_state["collected_names"]),
                        "tokens": totals.get("total_tokens", 0),
                        "latency_ms": wall_latency_ms,
                        "compute_ms": totals.get("total_latency", 0),
                    })

    async def check_for_interrupt() -> bool:
        snapshot = await _aget_state_with_retry(graph, run_config, ch.workspace_id)
        if not _has_pending_approval(snapshot, graph):
            return False
        pending_nodes = list(snapshot.next or [])
        tool_details = _tool_interrupts(snapshot)
        gated = _gated_nodes(graph, snapshot, tool_details)
        run_state["pausing"] = True
        run_state["pause_started_at"] = time.perf_counter()
        for pending_node in pending_nodes:
            await publish(_pending_update(pending_node, pending_node in gated, tool_details.get(pending_node)))
        return True

    def stream(value):
        return graph.astream(value, config=run_config, stream_mode=["updates", "custom"])

    async def stream_with_retry():
        try:
            async for item in stream(stream_input):
                yield item
        except psycopg.OperationalError:
            if resume:
                raise
            print(f"Workspace {ch.workspace_id}: stale DB connection mid-run, retrying stream once.")
            # If the first attempt already saved this run's progress, resume
            # from the checkpoint instead of restarting the run.
            snap = await _aget_state_with_retry(graph, run_config, ch.workspace_id)
            run_id = (stream_input or {}).get("run_id") if isinstance(stream_input, dict) else None
            already_applied = bool(
                snap and snap.next
                and run_id
                and (snap.values or {}).get("run_id") == run_id
            )
            async for item in stream(None if already_applied else stream_input):
                yield item

    run_state["pausing"] = False
    await publish({"type": "RUN_STATUS", "status": "running", "resume": resume,
                   "started_at": ch.started_at})
    try:
        await consume(stream_with_retry())
        paused = await check_for_interrupt()
        values = (await _aget_state_with_retry(graph, run_config, ch.workspace_id)).values or {}
        await publish({
            "type": "RUN_STATUS",
            "status": "paused" if paused else "completed",
            "elapsed_ms": _active_elapsed_ms(run_state),
            "tokens": values.get("total_tokens", 0),
        })
    except asyncio.CancelledError:
        if getattr(app.state, "agentsphere_shutting_down", False):
            return
        stopped = sorted(ch.running_nodes)
        try:
            snap = await graph.aget_state(run_config)
            if snap is not None and (snap.values or snap.next):
                # Close the thread (as if the merger ran) so the next prompt starts
                # cleanly instead of resuming the stopped run.
                await graph.aupdate_state(
                    run_config, {"event_logs": ["Run stopped by user."]}, as_node="merger",
                )
        except Exception as exc:  # the run is stopped either way
            print(f"Workspace {ch.workspace_id}: could not close stopped run: {exc}")
        for node in stopped:
            await publish({"type": "NODE_UPDATE", "node": node, "status": "cancelled",
                           "log": f"{_title(node)} Agent: Stopped."})
        await publish({"type": "RUN_STATUS", "status": "cancelled",
                       "elapsed_ms": _active_elapsed_ms(run_state)})
    except Exception as e:
        print(f"Graph {'Resume' if resume else 'Execution'} Error: {traceback.format_exc()}")
        failing_node = getattr(e, "node_name", None) or run_state["current_node"] or "orchestrator"
        await publish({
            "type": "NODE_UPDATE",
            "node": failing_node,
            "status": "error",
            "log": f"Execution failed{' on resume' if resume else ''}: {e}",
        })
        await publish({"type": "RUN_STATUS", "status": "error", "node": failing_node,
                       "message": str(e)[:500],
                       "elapsed_ms": _active_elapsed_ms(run_state)})


@app.websocket("/ws/{workspace_id}")
async def workspace_socket(websocket: WebSocket, workspace_id: str):
    if not _origin_allowed(websocket.headers.get("origin")):
        # Closing before accept rejects the handshake (HTTP 403).
        print(f"Rejected WebSocket from origin {websocket.headers.get('origin')!r}; "
              "add it to ALLOWED_ORIGINS if it is your frontend.")
        await websocket.close(code=1008)
        return
    if not _SAFE_ID_RE.fullmatch(workspace_id):
        await websocket.close(code=1008)
        return
    graph = getattr(websocket.app.state, "agentsphere_graph", None)
    if graph is None:
        await websocket.close(code=1013)
        return
    await websocket.accept()

    recursion_limit = getattr(websocket.app.state, "agentsphere_recursion_limit", None)
    if recursion_limit is None:
        recursion_limit = _parse_recursion_limit()
    run_config = {
        "configurable": {"thread_id": workspace_id},
        "recursion_limit": recursion_limit,
    }
    ch = runs.channel(workspace_id)
    connected = True

    async def raw_send(payload: dict) -> None:
        nonlocal connected
        if not connected:
            raise RuntimeError("socket closed")
        try:
            await websocket.send_json(payload)
        except Exception:
            connected = False
            raise

    # Rehydrate the last checkpoint before subscribing; bail immediately if the
    # client disconnects during rehydration so we leave no dead subscriber.
    try:
        rehydrate = await _workspace_state_payload(graph, workspace_id)
        await raw_send(rehydrate)
    except Exception as e:
        print(f"Rehydration error for workspace {workspace_id}: {e}")
        return

    # Atomically subscribe before replaying so no event is lost or duplicated,
    # and serialize all subsequent socket writes through the client writer task.
    send, writer_task = await ch.subscribe_with_replay(raw_send)

    async def notify(payload: dict) -> None:
        """Reply to this socket only, serialized through the writer queue."""
        msg = dict(payload)
        msg.setdefault("ts", now_ms())
        try:
            await send(msg)
        except Exception:
            pass

    try:
        while True:
            try:
                data = await websocket.receive_json()
            except WebSocketDisconnect:
                break
            except RuntimeError as e:
                if "disconnect message has been received" not in str(e):
                    print(f"Workspace {workspace_id}: RuntimeError reading message: {e}")
                break
            except Exception as e:
                print(f"Workspace {workspace_id}: failed to parse incoming message: {e}")
                continue

            # Valid JSON that is not an object (a list or a string) must not
            # kill the socket.
            if not isinstance(data, dict):
                print(f"Workspace {workspace_id}: ignored non-object message {str(data)[:120]!r}")
                continue

            action = data.get("action")

            # ------------------------------------------------------------
            # Stop the run in flight (or close a run paused for approval).
            # ------------------------------------------------------------
            if action in ("cancel", "stop"):
                async with _workspace_lock(workspace_id):
                    if not await runs.cancel(workspace_id):
                        snapshot = await _aget_state_with_retry(graph, run_config, workspace_id)
                        if _has_pending_approval(snapshot, graph):
                            pending_nodes = list(snapshot.next or [])
                            try:
                                await graph.aupdate_state(
                                    run_config,
                                    {"event_logs": ["Run stopped by user."]},
                                    as_node="merger",
                                )
                            except Exception as exc:
                                print(f"Workspace {workspace_id}: could not close paused run: {exc}")
                            ch.state.pop("pause_started_at", None)
                            for node in pending_nodes:
                                await ch.publish({
                                    "type": "NODE_UPDATE", "node": node, "status": "cancelled",
                                    "log": f"{_title(node)} Agent: Stopped while awaiting approval.",
                                })
                            await ch.publish({
                                "type": "RUN_STATUS", "status": "cancelled",
                                "elapsed_ms": _active_elapsed_ms(ch.state),
                            })
                        else:
                            await notify({"type": "RUN_STATUS", "status": "idle", "message": "Nothing is running."})
                continue

            # ------------------------------------------------------------
            # HITL decision: resume the paused checkpoint.
            # ------------------------------------------------------------
            if action in ("approve", "deny"):
                async with _workspace_lock(workspace_id):
                    if ch.running and ch.state.get("pausing"):
                        # "Awaiting approval" is announced just before the paused
                        # run's task ends; give it a moment to settle.
                        await asyncio.wait({ch.task}, timeout=1.5)
                    if ch.running:
                        await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                      "status": "running",
                                      "log": "A run is already in progress for this workspace."})
                        continue
                    snapshot = await _aget_state_with_retry(graph, run_config, workspace_id)
                    if not _has_pending_approval(snapshot, graph):
                        await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                      "status": "error", "log": "Nothing is currently awaiting approval."})
                        continue
                    pending_nodes = list(snapshot.next or [])
                    vals = snapshot.values or {}

                    # After a restart or reconnect, restore the outputs collected
                    # so far from the checkpoint and derive depth from the plan.
                    if not ch.state["collected_names"]:
                        ch.state["collected_names"] = list(vals.get("specialist_name", []) or [])
                        ch.state["collected_outputs"] = list(vals.get("specialist_output", []) or [])
                    plan = list(vals.get("execution_plan") or ch.state.get("execution_plan") or [])
                    ch.state["execution_plan"] = plan
                    if plan:
                        ch.state["current_depth"] = _derive_depth_from_plan(plan, vals.get("execution_queue") or [])

                    paused_at = ch.state.pop("pause_started_at", None)
                    if paused_at is not None:
                        ch.state["paused_duration"] = (
                            float(ch.state.get("paused_duration", 0.0))
                            + max(0.0, time.perf_counter() - paused_at)
                        )

                    tool_pending = _tool_interrupts(snapshot)
                    resume_input = None  # None resumes a plain node-level pause

                    if tool_pending:
                        resume_input = _build_tool_resume(snapshot, action == "approve")
                        for node_name in pending_nodes:
                            if node_name in tool_pending:
                                log = (f"{_title(node_name)} Agent: Tool approved, resuming..."
                                       if action == "approve"
                                       else f"{_title(node_name)} Agent: Tool denied, continuing without it...")
                            else:
                                log = f"{_title(node_name)} Agent: Resuming parallel step..."
                            await ch.publish({
                                "type": "NODE_UPDATE", "node": node_name, "status": "running",
                                "log": log,
                                "depth": ch.state["current_depth"],
                            })
                    elif action == "deny":
                        gated_set = _gated_nodes(graph, snapshot, tool_pending)
                        to_skip = [n for n in pending_nodes if n in gated_set]
                        ungated = [n for n in pending_nodes if n not in gated_set]
                        skip_note = "[Skipped — denied by reviewer before execution]"
                        update: dict = {
                            "specialist_output": [skip_note] * len(to_skip),
                            "specialist_name": to_skip,
                        }
                        if ungated:
                            current_queue = list(vals.get("execution_queue") or [])
                            requeued = ungated if len(ungated) > 1 else ungated[0]
                            update["execution_queue"] = [requeued] + current_queue
                        await graph.aupdate_state(run_config, update, as_node=to_skip[-1])
                        for node_name in to_skip:
                            ch.state["collected_names"].append(node_name)
                            ch.state["collected_outputs"].append(skip_note)
                            await ch.publish({
                                "type": "NODE_UPDATE", "node": node_name, "status": "error",
                                "log": f"{_title(node_name)} Agent: Denied by reviewer, skipped.",
                            })
                        for node_name in ungated:
                            await ch.publish({
                                "type": "NODE_UPDATE", "node": node_name, "status": "running",
                                "log": f"{_title(node_name)} Agent: Continuing without denied sibling...",
                                "depth": ch.state["current_depth"],
                            })
                    else:
                        for node_name in pending_nodes:
                            await ch.publish({
                                "type": "NODE_UPDATE", "node": node_name, "status": "running",
                                "log": f"{_title(node_name)} Agent: Approved, resuming...",
                                "depth": ch.state["current_depth"],
                            })

                    started = runs.start(
                        workspace_id,
                        lambda c, value=resume_input: _run_graph(c, graph, run_config, value, resume=True),
                        fresh=False,
                    )
                    if not started:
                        await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                      "status": "error",
                                      "log": "A run is already in progress for this workspace."})
                continue

            if action is not None:
                await notify({"type": "RUN_STATUS", "status": "error", "message": f"Unknown action: {action!r}."})
                continue

            # ------------------------------------------------------------
            # New creator/modifier run.
            # ------------------------------------------------------------
            user_prompt = data.get("prompt")
            if user_prompt is None or user_prompt == "":
                continue
            if not isinstance(user_prompt, str):
                await notify({"type": "RUN_STATUS", "status": "error", "message": "Prompt must be a string."})
                continue
            if not user_prompt.strip():
                continue
            if len(user_prompt) > MAX_WS_PROMPT_CHARS:
                await notify({
                    "type": "RUN_STATUS", "status": "error",
                    "message": f"Prompt exceeds the {MAX_WS_PROMPT_CHARS} character limit.",
                })
                continue

            mode = data.get("mode", "creator")
            if not isinstance(mode, str) or mode not in ALLOWED_WS_MODES:
                await notify({
                    "type": "RUN_STATUS", "status": "error",
                    "message": "Invalid mode: expected 'creator' or 'modifier'.",
                })
                continue

            rerun_target = data.get("rerun_target", "")
            if rerun_target is None:
                rerun_target = ""
            if not isinstance(rerun_target, str) or len(rerun_target) > 80:
                await notify({
                    "type": "RUN_STATUS", "status": "error",
                    "message": "Invalid rerun_target.",
                })
                continue
            if mode == "modifier" and rerun_target and rerun_target not in AGENT_REGISTRY:
                await notify({
                    "type": "RUN_STATUS", "status": "error",
                    "message": f"Unknown rerun_target agent: {rerun_target!r}.",
                })
                continue

            has_file_context = "file_context" in data and data["file_context"] is not None
            raw_file_context = data.get("file_context", "")
            if has_file_context:
                if not isinstance(raw_file_context, str):
                    await notify({
                        "type": "RUN_STATUS", "status": "error",
                        "message": "file_context must be a string.",
                    })
                    continue
                if len(raw_file_context) > MAX_WS_FILE_CONTEXT_CHARS:
                    await notify({
                        "type": "RUN_STATUS", "status": "error",
                        "message": f"file_context exceeds the {MAX_WS_FILE_CONTEXT_CHARS} character limit.",
                    })
                    continue

            async with _workspace_lock(workspace_id):
                if ch.running:
                    await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                  "status": "running",
                                  "log": "A run is already in progress for this workspace."})
                    continue

                # A run paused for approval must be approved/denied first; a new
                # prompt would otherwise be merged into the paused checkpoint.
                snapshot = await _aget_state_with_retry(graph, run_config, workspace_id)
                if snapshot is not None and _has_pending_approval(snapshot, graph):
                    tool_details = _tool_interrupts(snapshot)
                    gated = _gated_nodes(graph, snapshot, tool_details)
                    for pending_node in snapshot.next or []:
                        await notify(_pending_update(pending_node, pending_node in gated,
                                                     tool_details.get(pending_node)))
                    continue

                if has_file_context:
                    file_context = raw_file_context
                elif mode == "modifier" and snapshot is not None:
                    file_context = (snapshot.values or {}).get("file_context", "") or ""
                else:
                    file_context = ""

                inputs = {
                    "run_id": uuid4().hex,
                    "workspace_id": workspace_id,
                    "user_prompt": user_prompt,
                    "file_context": file_context,
                    "mode": mode,
                    "rerun_target": rerun_target,
                    "agent_tasks": {},
                }

                async def start_run(c, inputs=inputs, mode=mode, rerun_target=rerun_target):
                    await c.publish({
                        "type": "NODE_UPDATE",
                        "node": "orchestrator",
                        "status": "running",
                        "log": (
                            f"Orchestrator Agent: Modifier mode — re-running '{rerun_target or '?'}' directly, no planning call."
                            if mode == "modifier"
                            else "Orchestrator Agent: Planning the execution sequence..."
                        ),
                    })
                    await _run_graph(c, graph, run_config, inputs, resume=False)

                started = runs.start(workspace_id, start_run, fresh=True)
                if not started:
                    await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                  "status": "error",
                                  "log": "A run is already in progress for this workspace."})

    finally:
        ch.subscribers.discard(send)
        if writer_task is not None and not writer_task.done():
            writer_task.cancel()
            try:
                await writer_task
            except BaseException:
                pass
        runs.release(workspace_id)
