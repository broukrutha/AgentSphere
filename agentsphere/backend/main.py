import os
import json
import time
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

from core.common import normalize_model
from core.llm import is_legacy_openai_model, parse_model, provider_status
from core.research import search_backends
from core.runs import runs
from core.mcp_client import get_mcp
from core.graph import compile_graph, HITL_NODES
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
        where = """WHERE agent_name ILIKE %s OR agent_type ILIKE %s
                   OR COALESCE(workspace_id, '') ILIKE %s
                   OR COALESCE(thread_id, '') ILIKE %s
                   OR COALESCE(model, '') ILIKE %s
                   OR COALESCE(error, '') ILIKE %s
                   OR metadata::text ILIKE %s"""
        params = [f"%{term}%"] * 7
    offset = (page - 1) * page_size
    try:
        async with pool.connection() as conn:
            total_row = await conn.execute(
                f"SELECT COUNT(*) AS count FROM agent_telemetry {where}", params
            )
            total = (await total_row.fetchone())["count"]
            rows = await conn.execute(
                f"""SELECT id, occurred_at, agent_name, agent_type, workspace_id,
                           thread_id, success, latency_ms, tokens, error, model, metadata
                    FROM agent_telemetry {where}
                    ORDER BY occurred_at DESC, id DESC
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
                ORDER BY created_at DESC NULLS LAST
                """
            )
            rows = await cur.fetchall()
    return {"workspaces": [dict(row) for row in rows]}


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
    zip_bytes, paths = _build_deployment_zip(payload.files)
    bucket = os.getenv("AWS_S3_BUCKET")
    key_prefix = os.getenv("AWS_S3_PREFIX", "agentsphere/exports").strip("/")
    object_key = f"{key_prefix}/{payload.workspace_id}/{payload.destination}.zip"

    if bucket:
        try:
            import boto3
            boto3.client("s3").put_object(
                Bucket=bucket,
                Key=object_key,
                Body=zip_bytes,
                ContentType="application/zip",
                Metadata={"destination": payload.destination, "file-count": str(len(paths))},
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail="S3 is configured but boto3 is not installed on the backend.",
            ) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"S3 upload failed for {bucket}/{object_key}: {exc}",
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
    depths = {}
    for i, step in enumerate(plan or []):
        if isinstance(step, list):
            for name in step:
                depths[name] = i + 1
        elif isinstance(step, str):
            depths[step] = i + 1
    return depths


def _tool_interrupts(snapshot) -> dict:
    """Map node name -> payload of a tool-approval interrupt() raised inside
    that node. Empty when the pause is a plain node-level HITL pause."""
    out = {}
    for task in getattr(snapshot, "tasks", None) or []:
        for it in getattr(task, "interrupts", None) or []:
            out[task.name] = it.value
    return out

def _has_pending_approval(snapshot) -> bool:
    """True only when the checkpoint is paused for a human decision. A run that
    crashed (task has an error) is NOT pending, so the user can start over."""
    tasks = list(getattr(snapshot, "tasks", None) or [])
    if any(getattr(t, "error", None) for t in tasks):
        return False
    if any(getattr(t, "interrupts", None) for t in tasks):
        return True
    return bool(set(snapshot.next or []) & set(HITL_NODES))


def _build_tool_resume(snapshot, approved: bool):
    """Resume value for tool approvals. When several parallel agents are asking
    at once, answer each interrupt by id (if this LangGraph version exposes ids)."""
    ids = [
        getattr(it, "id", None)
        for task in (getattr(snapshot, "tasks", None) or [])
        for it in (getattr(task, "interrupts", None) or [])
    ]
    if len(ids) > 1 and all(ids):
        return Command(resume={i: {"approved": approved} for i in ids})
    return Command(resume={"approved": approved})

def _gated_nodes(graph, snapshot, tool_details: dict) -> set[str]:
    """Nodes in a paused step that actually need a decision. A gated agent
    pauses its whole parallel step, so the others are only waiting."""
    pending = set(snapshot.next or [])
    gated = set(tool_details) | (pending & set(getattr(graph, "interrupt_before_nodes", HITL_NODES) or []))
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
    try:
        state_snapshot = await graph.aget_state(run_config)
    except psycopg.OperationalError:
        print(f"Workspace {workspace_id}: stale DB connection while loading state, retrying once.")
        state_snapshot = await graph.aget_state(run_config)

    vals = (state_snapshot.values if state_snapshot else {}) or {}
    sp_names = vals.get("specialist_name", [])
    if isinstance(sp_names, str):
        sp_names = [s.strip() for s in sp_names.split(",") if s.strip()]

    plan = vals.get("execution_plan") or vals.get("execution_queue") or []
    depth_by_name = _depths_from_plan(plan)
    pending_nodes = list(state_snapshot.next or []) if state_snapshot else []
    gated = _gated_nodes(graph, state_snapshot, _tool_interrupts(state_snapshot)) if pending_nodes else set()

    meta_by_agent = {
        m.get("agent"): m for m in (vals.get("agent_meta") or []) if isinstance(m, dict)
    }
    timeline = []
    if vals.get("orchestrator_reasoning") or plan:
        timeline.append({
            "id": "orchestrator",
            "label": "Orchestrator",
            "kind": "orchestrator",
            "status": "completed",
            "depth": 0,
            "model": vals.get("orchestrator_model", ""),
        })

    for i, sp in enumerate(sp_names):
        meta = meta_by_agent.get(sp, {})
        outputs = vals.get("specialist_output") or []
        skipped = i < len(outputs) and str(outputs[i]).startswith("[Skipped")
        timeline.append({
            "id": sp,
            "label": sp.replace("_", " ").title(),
            "kind": "specialist",
            "status": "pending" if sp in pending_nodes else ("skipped" if skipped else "completed"),
            "owner": "Reviewer" if sp in gated else None,
            "gated": sp in gated,
            "depth": depth_by_name.get(sp, i + 1),
            "model": meta.get("model", ""),
            "sources": meta.get("sources", []),
            "latency_ms": meta.get("latency_ms", 0),
        })

    if pending_nodes:
        for pending_node in pending_nodes:
            if not any(n["id"] == pending_node for n in timeline):
                timeline.append({
                    "id": pending_node,
                    "label": pending_node.replace("_", " ").title(),
                    "kind": "specialist",
                    "status": "pending",
                    "owner": "Reviewer" if pending_node in gated else None,
                    "gated": pending_node in gated,
                    "depth": depth_by_name.get(pending_node, len(plan) or 1),
                })
    elif vals.get("final_artifact"):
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
        "timeline": timeline,
        # Only gated nodes ask for approval; their parallel siblings just wait.
        "pending_approval_nodes": [n for n in pending_nodes if n in gated],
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
    graph = getattr(app.state, "agentsphere_graph", None)
    if graph is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")

    try:
        return await _workspace_state_payload(graph, workspace_id)
    except Exception as e:
        print(f"Failed to load workspace {workspace_id}: {traceback.format_exc()}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to load workspace state: {e}",
        ) from e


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

    async def consume(stream) -> None:
        async for mode, payload in stream:
            if mode == "custom":
                if isinstance(payload, dict) and payload.get("node"):
                    msg = _custom_to_message(payload["node"], payload)
                    if msg:
                        await publish(msg)
                continue
            for node_name, node_state in (payload or {}).items():
                # "__interrupt__" is LangGraph's marker for an approval pause.
                if node_name == "__interrupt__":
                    continue
                node_state = node_state or {}
                run_state["current_node"] = node_name

                if node_name == "orchestrator":
                    queue = node_state.get("execution_queue", [])
                    await publish({
                        "type": "NODE_UPDATE",
                        "node": "orchestrator",
                        "status": "completed",
                        "log": f"Orchestrator Agent: Planned sequence {queue}.",
                        "reasoning": node_state.get("orchestrator_reasoning", ""),
                        "execution_queue": queue,
                        "execution_plan": node_state.get("execution_plan", queue),
                        "model": node_state.get("orchestrator_model", ""),
                    })

                elif node_name == "router":
                    next_agent = node_state.get("next_agent")
                    if next_agent and next_agent != "merger":
                        depth = run_state["current_depth"]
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
                        run_state["current_depth"] += 1
                    elif next_agent == "merger":
                        await publish({
                            "type": "NODE_UPDATE",
                            "node": "merger",
                            "status": "running",
                            "log": "Merger Agent: Formatting final artifact...",
                            "depth": run_state["current_depth"],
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
                    wall_latency_ms = int((time.perf_counter() - run_state["run_start"]) * 1000)
                    # The update holds only the merger's own delta; run totals
                    # live in the checkpoint.
                    totals = (await graph.aget_state(run_config)).values
                    await publish({
                        "type": "NODE_UPDATE",
                        "node": "merger",
                        "status": "completed",
                        "log": "Workflow complete.",
                        "artifact": node_state.get("final_artifact", ""),
                        "specialist_output": run_state["collected_outputs"],
                        "specialist_name": run_state["collected_names"],
                        "tokens": totals.get("total_tokens", 0),
                        "latency_ms": wall_latency_ms,
                        "compute_ms": totals.get("total_latency", 0),
                    })

    async def check_for_interrupt() -> bool:
        snapshot = await graph.aget_state(run_config)
        pending_nodes = list(snapshot.next or [])
        if not pending_nodes:
            return False
        tool_details = _tool_interrupts(snapshot)
        gated = _gated_nodes(graph, snapshot, tool_details)
        run_state["pausing"] = True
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
            snap = await graph.aget_state(run_config)
            already_applied = bool(
                snap and snap.next
                and (snap.values or {}).get("user_prompt") == (stream_input or {}).get("user_prompt")
            )
            async for item in stream(None if already_applied else stream_input):
                yield item

    run_state["pausing"] = False
    await publish({"type": "RUN_STATUS", "status": "running", "resume": resume,
                   "started_at": ch.started_at})
    try:
        await consume(stream_with_retry())
        paused = await check_for_interrupt()
        values = (await graph.aget_state(run_config)).values or {}
        await publish({
            "type": "RUN_STATUS",
            "status": "paused" if paused else "completed",
            "elapsed_ms": int((time.perf_counter() - run_state["run_start"]) * 1000),
            "tokens": values.get("total_tokens", 0),
        })
    except asyncio.CancelledError:
        stopped = sorted(ch.running_nodes)
        try:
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
                       "elapsed_ms": int((time.perf_counter() - run_state["run_start"]) * 1000)})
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
                       "elapsed_ms": int((time.perf_counter() - run_state["run_start"]) * 1000)})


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
        "recursion_limit": int(os.getenv("GRAPH_RECURSION_LIMIT", "20")),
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

    # Rehydrate the last checkpoint, then catch up on a run already in flight.
    try:
        await send(await _workspace_state_payload(graph, workspace_id))
        if ch.running:
            for event in ch.replay():
                await send(event)
    except Exception as e:
        print(f"Rehydration error: {e}")
    ch.subscribers.add(send)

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
            # Stop the run in flight.
            # ------------------------------------------------------------
            if action in ("cancel", "stop"):
                if not await runs.cancel(workspace_id):
                    await notify({"type": "RUN_STATUS", "status": "idle", "message": "Nothing is running."})
                continue

            # ------------------------------------------------------------
            # HITL decision: resume the paused checkpoint.
            # ------------------------------------------------------------
            if action in ("approve", "deny"):
                if ch.running and ch.state.get("pausing"):
                    # "Awaiting approval" is announced just before the paused
                    # run's task ends; give it a moment to settle.
                    await asyncio.wait({ch.task}, timeout=1.5)
                if ch.running:
                    await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                  "status": "running",
                                  "log": "A run is already in progress for this workspace."})
                    continue
                snapshot = await graph.aget_state(run_config)
                pending_nodes = list(snapshot.next or [])
                if not pending_nodes:
                    await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                                  "status": "error", "log": "Nothing is currently awaiting approval."})
                    continue

                # After a restart or reconnect, restore the outputs collected
                # so far from the checkpoint before continuing the same run.
                if not ch.state["collected_names"]:
                    vals = snapshot.values or {}
                    ch.state["collected_names"] = list(vals.get("specialist_name", []) or [])
                    ch.state["collected_outputs"] = list(vals.get("specialist_output", []) or [])

                tool_pending = _tool_interrupts(snapshot)
                resume_input = None  # None resumes a plain node-level pause

                if tool_pending:
                    resume_input = _build_tool_resume(snapshot, action == "approve")
                    for node_name in pending_nodes:
                        await ch.publish({
                            "type": "NODE_UPDATE", "node": node_name, "status": "running",
                            "log": (f"{_title(node_name)} Agent: Tool approved, resuming..."
                                    if action == "approve"
                                    else f"{_title(node_name)} Agent: Tool denied, continuing without it..."),
                            "depth": ch.state["current_depth"],
                        })
                elif action == "deny":
                    for node_name in pending_nodes:
                        skip_note = "[Skipped — denied by reviewer before execution]"
                        await graph.aupdate_state(
                            run_config,
                            {"specialist_output": [skip_note], "specialist_name": [node_name]},
                            as_node=node_name,
                        )
                        ch.state["collected_names"].append(node_name)
                        ch.state["collected_outputs"].append(skip_note)
                        await ch.publish({
                            "type": "NODE_UPDATE", "node": node_name, "status": "skipped",
                            "log": f"{_title(node_name)} Agent: Denied by reviewer, skipped.",
                        })
                else:
                    for node_name in pending_nodes:
                        await ch.publish({
                            "type": "NODE_UPDATE", "node": node_name, "status": "running",
                            "log": f"{_title(node_name)} Agent: Approved, resuming...",
                            "depth": ch.state["current_depth"],
                        })

                runs.start(
                    workspace_id,
                    lambda c, value=resume_input: _run_graph(c, graph, run_config, value, resume=True),
                    fresh=False,
                )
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
                await notify({"type": "NODE_UPDATE", "node": ch.state["current_node"],
                              "status": "running",
                              "log": "A run is already in progress for this workspace."})
                continue

            # A run paused for approval must be approved/denied first; a new
            # prompt would otherwise be merged into the paused checkpoint.
            snapshot = await graph.aget_state(run_config)
            if snapshot is not None and _has_pending_approval(snapshot):
                tool_details = _tool_interrupts(snapshot)
                gated = _gated_nodes(graph, snapshot, tool_details)
                for pending_node in snapshot.next or []:
                    await notify(_pending_update(pending_node, pending_node in gated,
                                                 tool_details.get(pending_node)))
                continue

            inputs = {
                "workspace_id": workspace_id,
                "user_prompt": user_prompt,
                "file_context": data.get("file_context", "") or "",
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

            runs.start(workspace_id, start_run, fresh=True)

    finally:
        ch.subscribers.discard(send)
        runs.release(workspace_id)
