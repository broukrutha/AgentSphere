import os
import json
import traceback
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
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from fastapi.middleware.cors import CORSMiddleware
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.types import Command

from core import history
from core.common import normalize_model
from core.llm import is_legacy_openai_model, parse_model, provider_status
from core.research import search_backends
from core.runs import Relay, now_ms, runs
from core.mcp_client import get_mcp
from core.graph import compile_graph
from core.run_state import (
    approval_id, gates, has_pending_approval, outcome, pending_updates, saved_state, step_of, title, tool_interrupts,
)
from core.agents import AGENT_DEFAULTS, AGENT_REGISTRY
from core.registry import configure_registry
from core.telemetry import configure as configure_telemetry


# Move registry rows off retired providers on startup (see lifespan).
MIGRATE_LEGACY_MODELS = os.getenv("MIGRATE_LEGACY_MODELS", "true").strip().lower() not in {
    "0", "false", "no", "off",
}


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
    move to the agent's current default; Groq and Gemini choices are kept."""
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
                UPDATE agent_registry SET model = %s, updated_at = NOW()
                WHERE id = %s AND (
                    model IS NULL
                    OR model ILIKE 'groq:openai/%%'
                    OR NOT (model ILIKE 'groq:%%' OR model ILIKE 'gemini:%%')
                )
                """,
                (defaults["model"], agent_id),
            )


@asynccontextmanager
async def lifespan(app: FastAPI):
    database_url = _require_database_url()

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

        # This used to crash the whole app on startup if the DB role lacked
        # CREATE EXTENSION privileges (common on some managed Postgres
        # tiers). Degrade gracefully instead — log a warning and keep
        # booting, since pgvector isn't required for the core
        # graph/checkpointing path.
        try:
            async with await psycopg.AsyncConnection.connect(
                database_url, autocommit=True
            ) as vector_conn:
                await vector_conn.execute("CREATE EXTENSION IF NOT EXISTS vector;")
        except Exception as e:
            print(
                f"Warning: could not ensure the 'vector' Postgres extension exists ({e}). "
                "Continuing startup without it — features that depend on pgvector may not work."
            )

        app.state.agentsphere_pool = pool
        configure_registry(pool)
        configure_telemetry(pool)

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
        await runs.shutdown()
        await get_mcp().stop()
        await pool.close()


APP_VERSION = "0.8.0"

app = FastAPI(title="AgentSphere", version=APP_VERSION, lifespan=lifespan)

_allowed_origins = [
    o.strip().rstrip("/")
    for o in os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",")
    if o.strip()
]



def _origin_allowed(origin: str | None) -> bool:
    """CORS does not cover WebSockets: without this check any website open in
    the user's browser could drive a local AgentSphere (run prompts on their
    Groq key, approve its own tool calls). Browsers always send Origin on a
    WebSocket handshake; non-browser clients (scripts, tests) send none."""
    return origin is None or "*" in _allowed_origins or origin.rstrip("/") in _allowed_origins


app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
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
    return {
        "service": "agentsphere",
        "version": APP_VERSION,
        "status": "ok" if pool is not None and graph is not None else "starting",
        "database": pool is not None,
        "s3_enabled": bool(os.getenv("AWS_S3_BUCKET")),
        "graph": graph is not None,
        "agents": sorted(AGENT_REGISTRY),
        "mcp_servers": dict(get_mcp().status),
        "providers": provider_status(),
        "search": search_backends(),
        "llm_ready": any(p["configured"] for p in provider_status().values()),
    }


class WorkspaceName(BaseModel):
    name: str = Field(min_length=1, max_length=80)


@app.put("/workspace/{workspace_id}/name")
async def set_workspace_name(workspace_id: str, payload: WorkspaceName):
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
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT name FROM workspace_meta WHERE workspace_id = %s",
                (workspace_id,),
            )
            row = await cur.fetchone()
    return {"workspace_id": workspace_id, "name": row["name"] if row else None}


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
    params = []
    if term:
        where = """WHERE t.agent_name ILIKE %s OR t.agent_type ILIKE %s
                   OR REPLACE(t.agent_name, '_', ' ') ILIKE %s
                   OR COALESCE(t.workspace_id, '') ILIKE %s
                   OR COALESCE(t.thread_id, '') ILIKE %s
                   OR COALESCE(m.name, '') ILIKE %s
                   OR COALESCE(t.model, '') ILIKE %s
                   OR COALESCE(t.error, '') ILIKE %s
                   OR t.metadata::text ILIKE %s"""
        params = [f"%{term}%"] * where.count("%s")
    source = """agent_telemetry t
                LEFT JOIN workspace_meta m ON m.workspace_id = COALESCE(t.workspace_id, t.thread_id)"""
    offset = (page - 1) * page_size
    try:
        async with pool.connection() as conn:
            total_row = await conn.execute(
                f"SELECT COUNT(*) AS count FROM {source} {where}", params
            )
            total = (await total_row.fetchone())["count"]
            rows = await conn.execute(
                f"""SELECT t.id, t.occurred_at, t.agent_name, t.agent_type, t.workspace_id,
                           m.name AS workspace_name, t.thread_id, t.success, t.latency_ms,
                           t.tokens, t.error, t.model, t.metadata
                    FROM {source} {where}
                    ORDER BY t.occurred_at DESC, t.id DESC
                    LIMIT %s OFFSET %s""",
                params + [page_size, offset],
            )
            items = [dict(row) for row in await rows.fetchall()]
        return {
            "items": items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "pages": (total + page_size - 1) // page_size,
        }
    except Exception as exc:
        print(f"Failed to load telemetry logs: {traceback.format_exc()}")
        raise HTTPException(status_code=500, detail=f"Failed to load logs: {exc}") from exc


@app.get("/workspaces")
async def list_workspaces():
    """List the sessions persisted by LangGraph's Postgres checkpointer."""
    pool = _database_pool()
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT COALESCE(cp.thread_id, m.workspace_id) AS thread_id,
                       m.name AS name,
                       COALESCE(cp.created_at, m.created_at) AS created_at,
                       GREATEST(cp.updated_at, m.updated_at) AS updated_at,
                       COALESCE(cp.tokens, 0) AS tokens,
                       COALESCE(cp.completed, FALSE) AS completed,
                       COALESCE(cp.status, 'new') AS status
                FROM (
                    SELECT latest.thread_id,
                           MIN((c.checkpoint->>'ts')::timestamptz) AS created_at,
                           (latest.checkpoint->>'ts')::timestamptz AS updated_at,
                           COALESCE((latest.checkpoint->'channel_values'->>'total_tokens')::bigint, 0) AS tokens,
                           (latest.checkpoint->'channel_values'->>'final_artifact') IS NOT NULL
                               AND latest.checkpoint->'channel_values'->>'final_artifact' <> '' AS completed,
                           CASE WHEN latest.checkpoint->'channel_values'->>'final_artifact' IS NOT NULL
                                      AND latest.checkpoint->'channel_values'->>'final_artifact' <> ''
                                THEN 'completed' ELSE 'in_progress' END AS status
                    FROM (
                        SELECT DISTINCT thread_id FROM checkpoints
                    ) sessions
                    JOIN LATERAL (
                        SELECT thread_id, checkpoint
                        FROM checkpoints
                        WHERE thread_id = sessions.thread_id
                        ORDER BY checkpoint_id DESC
                        LIMIT 1
                    ) latest ON TRUE
                    JOIN checkpoints c ON c.thread_id = latest.thread_id
                    GROUP BY latest.thread_id, latest.checkpoint
                ) cp
                FULL OUTER JOIN workspace_meta m ON m.workspace_id = cp.thread_id
                ORDER BY updated_at DESC NULLS LAST
                """
            )
            rows = await cur.fetchall()
    return {"workspaces": [
        {**row, "status": "running"} if runs.is_running(row["thread_id"]) else dict(row) for row in rows
    ]}


@app.get("/workspace/{workspace_id}/results")
async def workspace_results(
    workspace_id: str,
    before: str | None = Query(None, min_length=1, max_length=128),
    limit: int = Query(20, ge=1, le=50),
):
    async with _database_pool().connection() as conn:
        return await history.list_results(conn, workspace_id, before, limit)


@app.get("/workspace/{workspace_id}/results/{result_id}")
async def workspace_result(workspace_id: str, result_id: str):
    async with _database_pool().connection() as conn:
        return await history.get_result(conn, workspace_id, result_id)


@app.post("/workspace/{workspace_id}/results/{result_id}/copy", status_code=201)
async def copy_workspace_result(workspace_id: str, result_id: str):
    async with _database_pool().connection() as conn:
        return await history.copy_result(conn, workspace_id, result_id, f"ws_{uuid4()}")


@app.post("/workspace/{workspace_id}/duplicate")
async def duplicate_workspace(workspace_id: str):
    """Copy all checkpoint rows for a session into a new session id."""
    pool = _database_pool()
    new_id = f"ws_{uuid4()}"
    async with pool.connection() as conn:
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
                SELECT %s, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
                FROM checkpoints WHERE thread_id = %s
                """,
                (new_id, workspace_id),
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
    return {"workspace_id": new_id, "source_workspace_id": workspace_id}


class DeploymentFile(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    content: str


class DeploymentRequest(BaseModel):
    delivery: Literal["download", "s3", "auto"] = "auto"
    workspace_id: str = Field(min_length=1, max_length=200)
    destination: str = Field(min_length=1, max_length=80)
    files: list[DeploymentFile] = Field(min_length=1, max_length=500)


def _safe_artifact_path(path: str) -> str:
    """Normalize a generated path and reject zip-slip / absolute paths."""
    normalized = path.replace("\\", "/").strip()
    if not normalized or normalized.startswith("/") or re.match(r"^[A-Za-z]:", normalized):
        raise ValueError(f"Invalid artifact path: {path!r}")
    parts = [part for part in normalized.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise ValueError(f"Artifact path escapes the package root: {path!r}")
    if not parts or any("\x00" in part for part in parts):
        raise ValueError(f"Invalid artifact path: {path!r}")
    return "/".join(parts)


def _build_deployment_zip(files: list[DeploymentFile]) -> tuple[bytes, list[str]]:
    seen: set[str] = set()
    total_size = 0
    safe_files: list[tuple[str, str]] = []
    for item in files:
        if len(item.content.encode("utf-8")) > 5_000_000:
            raise HTTPException(status_code=413, detail=f"Artifact file is too large: {item.path}")
        total_size += len(item.content.encode("utf-8"))
        if total_size > 20_000_000:
            raise HTTPException(status_code=413, detail="Selected artifact exceeds the 20 MB package limit.")
        try:
            path = _safe_artifact_path(item.path)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if path in seen:
            raise HTTPException(status_code=400, detail=f"Duplicate artifact path: {path}")
        seen.add(path)
        safe_files.append((path, item.content))
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, content in safe_files:
            archive.writestr(path, content)
    return output.getvalue(), [path for path, _ in safe_files]


@app.post("/deploy/export")
async def deploy_export(payload: DeploymentRequest):
    """Validate and package selected files, uploading to S3 when configured.

    Without S3 configuration the zip is returned directly, which keeps local
    development and browser downloads safe without writing generated artifacts
    to the server filesystem.
    """
    if not re.fullmatch(r"[A-Za-z0-9_-]+", payload.destination):
        raise HTTPException(status_code=400, detail="Destination must contain only letters, numbers, '_' or '-'.")
    bucket = os.getenv("AWS_S3_BUCKET") if payload.delivery != "download" else None
    if payload.delivery == "s3" and not bucket:
        raise HTTPException(status_code=503, detail="S3 is not configured. Choose Download ZIP.")
    if bucket and not re.fullmatch(r"[A-Za-z0-9_-]+", payload.workspace_id):
        raise HTTPException(status_code=400, detail="Invalid workspace for S3 export.")
    zip_bytes, paths = await asyncio.to_thread(_build_deployment_zip, payload.files)
    key_prefix = os.getenv("AWS_S3_PREFIX", "agentsphere/exports").strip("/")
    object_key = f"{key_prefix}/{payload.workspace_id}/{payload.destination}.zip"

    if bucket:
        try:
            import boto3
            await asyncio.to_thread(
                lambda: boto3.client("s3").put_object(
                    Bucket=bucket,
                    Key=object_key,
                    Body=zip_bytes,
                    ContentType="application/zip",
                    Metadata={"destination": payload.destination, "file-count": str(len(paths))},
                )
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail="S3 is configured but boto3 is not installed on the backend.",
            ) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail="S3 upload failed. Check the bucket configuration or download a ZIP.",
            ) from exc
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

    # Only allow tools that are actually exposed by a connected MCP server.
    unknown = [t for t in payload.tools if get_mcp().get(t) is None]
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
                (payload.system_prompt, model, payload.temperature,
                 json.dumps(payload.tools), agent_id),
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
    if payload.transport == "stdio" and not payload.command:
        raise HTTPException(status_code=400, detail="stdio servers need a command.")
    if payload.transport == "http" and not payload.url:
        raise HTTPException(status_code=400, detail="http servers need a url.")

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
                (payload.name, payload.transport, payload.command,
                 json.dumps(payload.args), payload.url,
                 json.dumps(payload.env_vars), payload.auth_env, payload.enabled),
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
    async with pool.connection() as conn:
        await conn.execute("DELETE FROM mcp_servers WHERE name = %s", (name,))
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
    await get_mcp().connect(dict(row))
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
    await runs.cancel(workspace_id)   # stop a run in flight first
    pool = _database_pool()

    try:
        # Delete explicitly through the shared pool so the request uses the
        # same healthy/reconnecting connection path as the other workspace
        # endpoints. The checkpointer's internal connection can be stale after
        # a Neon suspend and may make an otherwise valid delete appear broken.
        async with pool.connection() as conn:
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
    except Exception as e:
        print(f"Failed to delete workspace {workspace_id}: {traceback.format_exc()}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to delete workspace: {e}",
        ) from e

    return {"status": "deleted", "workspace_id": workspace_id}


def _build_tool_resume(snapshot, approved: bool):
    """Resume value for tool approvals. When several parallel agents are asking
    at once, answer each interrupt by id (if this LangGraph version exposes ids)."""
    requests = [
        (getattr(it, "id", None), {"approved": approved, "request": it.value})
        for task in (getattr(snapshot, "tasks", None) or [])
        for it in (getattr(task, "interrupts", None) or [])
    ]
    if len(requests) > 1 and all(key for key, _ in requests):
        return Command(resume=dict(requests))
    # Without interrupt IDs, one decision cannot safely approve unlike calls.
    return Command(resume=requests[0][1] if len(requests) == 1 else {"approved": False})


async def _workspace_state(graph, workspace_id: str) -> dict:
    """What a tab needs to show this workspace: the run in flight, or the
    checkpoint of the last one."""
    ch = runs.get(workspace_id)
    if ch and ch.running:
        return ch.snapshot()
    run_config = {"configurable": {"thread_id": workspace_id}}
    try:
        snapshot = await graph.aget_state(run_config)
    except psycopg.OperationalError:
        print(f"Workspace {workspace_id}: stale DB connection while loading state, retrying once.")
        snapshot = await graph.aget_state(run_config)
    return saved_state(graph, snapshot)


@app.get("/workspace/{workspace_id}/state")
async def workspace_state(workspace_id: str):
    """Return the latest checkpoint state before the live socket connects."""
    graph = getattr(app.state, "agentsphere_graph", None)
    if graph is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")

    try:
        return await _workspace_state(graph, workspace_id)
    except Exception as e:
        print(f"Failed to load workspace {workspace_id}: {traceback.format_exc()}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to load workspace state: {e}",
        ) from e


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


async def _close_stopped_run(ch, graph, run_config) -> None:
    """End a run the user stopped, keeping the steps that finished."""
    elapsed_ms = ch.stop_clock()
    stopped = sorted(ch.open_nodes)
    try:
        # Close the thread (as if the merger ran) so the next prompt starts
        # cleanly instead of resuming the stopped run.
        await graph.aupdate_state(run_config, {"event_logs": ["Run stopped by user."]}, as_node="merger")
    except Exception as exc:  # the run is stopped either way
        print(f"Workspace {ch.workspace_id}: could not close stopped run: {exc}")
    for node in stopped:
        await ch.publish({"type": "NODE_UPDATE", "node": node, "status": "cancelled",
                          "log": f"{title(node)} Agent: Stopped."})
    await ch.publish({"type": "RUN_STATUS", "status": "cancelled", "elapsed_ms": elapsed_ms})


async def _run_graph(ch, graph, run_config, stream_input, *, resume: bool) -> None:
    """Execute (or resume) the graph for one workspace and publish everything
    that happens to the workspace's channel."""
    publish = ch.publish
    run_state = ch.state

    async def running(node: str, log: str, depth: int) -> None:
        await publish({"type": "NODE_UPDATE", "node": node, "status": "running",
                       "log": f"{title(node)} Agent: {log}", "depth": depth})

    async def on_update(node_name: str, node_state: dict) -> None:
        run_state["current_node"] = node_name
        if node_name == "orchestrator":
            queue = node_state.get("execution_queue", [])
            plan = node_state.get("execution_plan", queue)
            run_state["plan_steps"] = len(plan)
            await publish({
                "type": "NODE_UPDATE",
                "node": "orchestrator",
                "status": "completed",
                "log": f"Orchestrator Agent: Planned sequence {queue}.",
                "reasoning": node_state.get("orchestrator_reasoning", ""),
                "execution_queue": queue,
                "execution_plan": plan,
                "agent_tasks": node_state.get("agent_tasks") or {},
                "model": node_state.get("orchestrator_model", ""),
            })

        elif node_name == "router":
            next_agent = node_state.get("next_agent")
            if next_agent == "merger":
                await running("merger", "Formatting final artifact...", run_state["plan_steps"] + 1)
            elif next_agent:
                depth = run_state["plan_steps"] - len(node_state.get("execution_queue") or [])
                agents = next_agent if isinstance(next_agent, list) else [next_agent]
                if gates(graph) & set(agents):
                    return      # it waits for permission first, which is reported next
                for agent in agents:
                    await running(agent, "Working in parallel..." if len(agents) > 1 else "Working...", depth)

        # A step that is picked up again repeats the results of the agents that
        # had finished (or were denied): those have been reported.
        elif node_name in AGENT_REGISTRY and node_name in ch.open_nodes:
            meta = (node_state.get("agent_meta") or [{}])[-1] or {}
            await publish({
                "type": "NODE_UPDATE",
                "node": node_name,
                "status": "completed",
                "log": f"{title(node_name)} Agent: Done. Returning to router.",
                "artifact": (node_state.get("specialist_output") or [""])[-1],
                "tool_calls": node_state.get("tool_calls", []),
                "model": meta.get("model", ""),
                "sources": meta.get("sources", []),
                "tokens": meta.get("tokens", 0),
                "latency_ms": meta.get("latency_ms", 0),
            })

        elif node_name == "merger":
            # The update holds only the merger's own delta; the whole run is
            # in the checkpoint.
            values = (await graph.aget_state(run_config)).values
            run_state["finished"] = True
            await publish({
                "type": "NODE_UPDATE",
                "node": "merger",
                "status": "completed",
                "log": "Workflow complete.",
                "artifact": node_state.get("final_artifact", ""),
                "specialist_output": values.get("specialist_output", []),
                "specialist_name": values.get("specialist_name", []),
                "tokens": values.get("total_tokens", 0),
                "latency_ms": ch.elapsed_ms(),
                "compute_ms": values.get("total_latency", 0),
            })

    async def consume(stream) -> None:
        async for mode, payload in stream:
            if mode == "custom":
                if isinstance(payload, dict) and payload.get("node"):
                    msg = _custom_to_message(payload["node"], payload)
                    if msg:
                        await publish(msg)
                continue
            for node_name, node_state in (payload or {}).items():
                # Names like "__interrupt__" are LangGraph's own markers.
                if not node_name.startswith("__"):
                    await on_update(node_name, node_state or {})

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
            snap = await graph.aget_state(run_config)
            already_applied = bool(
                snap and snap.next
                and (snap.values or {}).get("user_prompt") == (stream_input or {}).get("user_prompt")
            )
            async for item in stream(None if already_applied else stream_input):
                yield item

    async def finish(status: str) -> None:
        saved = await graph.aget_state(run_config)
        tokens = (saved.values or {}).get("total_tokens", 0)
        await publish({"type": "RUN_STATUS", "status": status, "elapsed_ms": ch.stop_clock(), "tokens": tokens,
                       "approval_id": approval_id(saved) if status == "paused" else None})

    run_state["pausing"] = run_state["finished"] = False
    ch.start_clock()
    await publish({"type": "RUN_STATUS", "status": "running", "resume": resume, "elapsed_ms": ch.elapsed_ms()})
    try:
        await consume(stream_with_retry())
        snapshot = await graph.aget_state(run_config)
        if snapshot.next:
            run_state["pausing"] = True
            for update in pending_updates(graph, snapshot):
                await publish(update)
        await finish("paused" if snapshot.next else "completed")
    except asyncio.CancelledError:
        if run_state["finished"]:   # stopped a moment too late: the result is there
            await finish("completed")
        else:
            await _close_stopped_run(ch, graph, run_config)
    except Exception as e:
        print(f"Graph {'Resume' if resume else 'Execution'} Error: {traceback.format_exc()}")
        failing_node = getattr(e, "node_name", None) or run_state["current_node"] or "orchestrator"
        # The agents working beside it were stopped with it.
        for node in sorted(ch.open_nodes - {failing_node}):
            await publish({"type": "NODE_UPDATE", "node": node, "status": "cancelled",
                           "log": f"{title(node)} Agent: Stopped, another agent in this step failed."})
        await publish({
            "type": "NODE_UPDATE",
            "node": failing_node,
            "status": "error",
            "log": f"Execution failed{' on resume' if resume else ''}: {e}",
        })
        await publish({"type": "RUN_STATUS", "status": "error", "node": failing_node,
                       "message": str(e)[:500], "elapsed_ms": ch.stop_clock()})


async def _resume_run(ch, graph, run_config, snapshot, resume_input, log: str) -> None:
    """Pick the run in the checkpoint up again."""
    values = snapshot.values or {}
    if not ch.events:
        # The server restarted, or every tab was closed, since the run last
        # moved: a tab that joins now starts from the checkpoint.
        ch.base = saved_state(graph, snapshot)
    ch.state["plan_steps"] = len(values.get("execution_plan") or [])
    denied = set(values.get("denied") or [])

    async def resumed(channel):
        for node in snapshot.next or []:
            state = "skipped" if node in denied else "running"
            await channel.publish({
                "type": "NODE_UPDATE", "node": node, "status": state, "depth": step_of(values),
                "log": f"{title(node)} Agent: {'Denied by reviewer, skipped.' if node in denied else log}",
            })
        await _run_graph(channel, graph, run_config, resume_input, resume=True)

    runs.start(ch.workspace_id, resumed, fresh=False)


ALREADY_RUNNING = "A run is already in progress in this workspace."


@app.websocket("/ws/{workspace_id}")
async def workspace_socket(websocket: WebSocket, workspace_id: str):
    if not _origin_allowed(websocket.headers.get("origin")):
        # Closing before accept rejects the handshake (HTTP 403).
        print(f"Rejected WebSocket from origin {websocket.headers.get('origin')!r}; "
              "add it to ALLOWED_ORIGINS if it is your frontend.")
        await websocket.close(code=1008)
        return
    await websocket.accept()

    graph = websocket.app.state.agentsphere_graph
    run_config = {
        "configurable": {"thread_id": workspace_id},
        "recursion_limit": int(os.getenv("GRAPH_RECURSION_LIMIT", "100")),
    }
    ch = runs.channel(workspace_id)
    connected = True

    async def send(payload: dict) -> None:
        nonlocal connected
        if not connected:
            raise RuntimeError("socket closed")
        try:
            await websocket.send_json(payload)
        except Exception:
            connected = False
            raise

    async def notify(payload: dict) -> None:
        """Reply to this socket only."""
        try:
            await send(payload)
        except Exception:
            pass

    async def refuse(message: str) -> None:
        """Say why nothing was started, and show the run that is in the way."""
        await notify({"type": "RUN_STATUS", "status": "busy", "message": message})
        await notify(await _workspace_state(graph, workspace_id))

    # Subscribed before anything is loaded, so no event of a run in flight is
    # missed; the relay lets them through once this tab has caught up.
    relay = Relay(ch, send)
    try:
        # Navigation can close the tab or cancel this handler during the
        # initial read. Always release the subscription in the same finally.
        try:
            await relay.catch_up(lambda: _workspace_state(graph, workspace_id))
        except WebSocketDisconnect:
            return
        except Exception as e:
            print(f"Rehydration error: {e}")
            # A failed checkpoint read still allows a connected tab to start a run.
            await notify({"type": "RUN_STATUS", "status": "idle", "message": "The saved run could not be loaded."})

        while connected:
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

            # Reading the checkpoint yields control. Serialize the check and
            # decision per workspace so another tab cannot act on a stale read.
            async with ch.commands:
                action = data.get("action")

                # ------------------------------------------------------------
                # Stop the run in flight.
                # ------------------------------------------------------------
                if action in ("cancel", "stop"):
                    if await runs.cancel(workspace_id):
                        continue
                    snapshot = await graph.aget_state(run_config)
                    if ch.running or not has_pending_approval(graph, snapshot):
                        await notify({"type": "RUN_STATUS", "status": "idle", "message": "Nothing is running."})
                        continue
                    # Paused for permission: there is no task to stop, only a
                    # question to take back.
                    ch.open_nodes.update(snapshot.next or [])
                    await _close_stopped_run(ch, graph, run_config)
                    continue

                # ------------------------------------------------------------
                # Continue the run in the checkpoint: a decision on a paused
                # step, or another try at a failed one.
                # ------------------------------------------------------------
                if action in ("approve", "deny", "retry"):
                    if ch.running and ch.state.get("pausing"):
                        # "Awaiting approval" is announced just before the paused
                        # run's task ends; give it a moment to settle.
                        await asyncio.wait({ch.task}, timeout=1.5)
                    if ch.running:
                        await refuse(ALREADY_RUNNING)
                        continue
                    snapshot = await graph.aget_state(run_config)
                    status = outcome(graph, snapshot)

                    if action == "retry":
                        if not snapshot.next or status == "paused":
                            await notify({"type": "RUN_STATUS", "status": "idle", "message": "There is no failed step to try again."})
                            continue
                        # Finished steps are kept: only the failed step runs again.
                        await _resume_run(ch, graph, run_config, snapshot, None, "Trying again...")
                        continue

                    if status != "paused":
                        await notify({"type": "RUN_STATUS", "status": "idle",
                                      "message": "Nothing is currently awaiting approval."})
                        continue
                    if "approval_id" in data and data["approval_id"] != approval_id(snapshot):
                        await refuse("The approval request changed. Review the current one.")
                        continue
                    approved = action == "approve"
                    resume_input = None  # None resumes a plain node-level pause
                    log = "Approved, resuming..."
                    if tool_interrupts(snapshot):
                        resume_input = _build_tool_resume(snapshot, approved)
                        log = "Tool approved, resuming..." if approved else "Tool denied, continuing without it..."
                    elif not approved:
                        # Only the agents that asked are denied. The step is handed
                        # out again and the others in it do their work.
                        gated = [u["node"] for u in pending_updates(graph, snapshot) if u["gated"]]
                        await graph.aupdate_state(run_config, {"denied": gated}, as_node="router")
                        snapshot = await graph.aget_state(run_config)
                        log = "Working..."
                    await _resume_run(ch, graph, run_config, snapshot, resume_input, log)
                    continue

                # ------------------------------------------------------------
                # New creator/modifier run.
                # ------------------------------------------------------------
                user_prompt = data.get("prompt")
                if not user_prompt or not isinstance(user_prompt, str):
                    continue
                mode = data.get("mode", "creator")
                rerun_target = data.get("rerun_target", "")

                if ch.running:
                    await refuse(ALREADY_RUNNING)
                    continue

                # A run paused for approval must be approved/denied first; a new
                # prompt would otherwise be merged into the paused checkpoint.
                snapshot = await graph.aget_state(run_config)
                if snapshot is not None and has_pending_approval(graph, snapshot):
                    await refuse("Answer the open question first, or stop that run.")
                    continue

                inputs = {
                    "workspace_id": workspace_id,
                    "user_prompt": user_prompt,
                    "file_context": data.get("file_context", "") or "",
                    "explicit_context": data.get("explicit_context") is True,
                    "mode": mode,
                    "rerun_target": rerun_target,
                    "agent_tasks": {},
                }

                async def start_run(c, inputs=inputs, mode=mode, rerun_target=rerun_target):
                    await c.publish({
                        "type": "NODE_UPDATE",
                        "node": "orchestrator",
                        "status": "running",
                        "prompt": inputs["user_prompt"],
                        "log": (
                            f"Orchestrator Agent: Modifier mode — re-running '{rerun_target or '?'}' directly, no planning call."
                            if mode == "modifier"
                            else "Orchestrator Agent: Planning the execution sequence..."
                        ),
                    })
                    await _run_graph(c, graph, run_config, inputs, resume=False)

                if not runs.start(workspace_id, start_run, fresh=True):
                    await refuse(ALREADY_RUNNING)
                    continue

                # A send on the client only queues bytes. Confirm acceptance to the
                # originating tab, keeping request IDs out of broadcasts and replay.
                request_id = data.get("request_id")
                if isinstance(request_id, str) and 0 < len(request_id) <= 64:
                    await notify({"type": "PROMPT_ACCEPTED", "request_id": request_id, "ts": now_ms()})

    finally:
        relay.close()
        runs.release(workspace_id)
