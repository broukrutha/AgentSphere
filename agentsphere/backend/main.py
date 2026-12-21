"""AgentSphere backend: FastAPI app factory, lifespan and middleware.

Routes live in ``api/``; the LangGraph workflow in ``core/graph.py``.
Run with ``uvicorn main:app`` (single worker; see core/runs.py).
"""

from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

from api import agents, deploy, health, logs, mcp, workspaces, ws
from core import config
from core.agents import AGENT_DEFAULTS
from core.db import build_pool, ensure_schema, require_database_url, set_pool
from core.graph import compile_graph
from core.logs import configure_logging, get_logger
from core.mcp_client import get_mcp
from core.registry import configure_registry
from core.runs import hub
from core.security import auth_enabled, new_error_id, require_api_key

APP_VERSION = "0.7.0"

configure_logging()
log = get_logger("main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    pool = build_pool(require_database_url())
    await pool.open(wait=True)
    set_pool(pool)
    try:
        checkpointer = AsyncPostgresSaver(pool)
        await checkpointer.setup()
        await ensure_schema(pool, AGENT_DEFAULTS)

        app.state.agentsphere_pool = pool
        configure_registry(pool)

        # Connect every enabled MCP server. A failing or policy-blocked
        # server only records a status; it never blocks the app from booting.
        async with pool.connection() as conn:
            cur = await conn.execute("SELECT * FROM mcp_servers WHERE enabled = TRUE")
            server_rows = [dict(r) for r in await cur.fetchall()]
        await get_mcp().start(server_rows)

        app.state.agentsphere_checkpointer = checkpointer
        app.state.agentsphere_graph = compile_graph(checkpointer=checkpointer)
        if not auth_enabled():
            log.warning(
                "AGENTSPHERE_API_KEY is not set: the API and WebSocket are unauthenticated. "
                "Only expose this backend on localhost."
            )
        yield
    finally:
        await hub.shutdown()
        await get_mcp().stop()
        app.state.agentsphere_graph = None
        app.state.agentsphere_pool = None
        set_pool(None)
        await pool.close()


def create_app(*, use_lifespan: bool = True) -> FastAPI:
    app = FastAPI(
        title="AgentSphere",
        version=APP_VERSION,
        lifespan=lifespan if use_lifespan else None,
        # Bodies above this size are rejected with 413 before they are read
        # into memory (the export endpoint is the largest legitimate user).
        max_body_size=config.max_request_bytes(),
    )

    origins = config.allowed_origins()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        # The API uses a bearer key, never cookies, so credentials stay off;
        # that also keeps "*" origins from becoming dangerous.
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization", "X-API-Key"],
        expose_headers=["Content-Disposition", "X-AgentSphere-Export-Files"],
    )

    @app.exception_handler(Exception)
    async def unhandled_error(request: Request, exc: Exception):
        # Never leak stack traces or driver messages to clients.
        error_id = new_error_id()
        log.error(
            "Unhandled error on %s %s (ref %s)", request.method, request.url.path, error_id, exc_info=exc
        )
        return JSONResponse(
            {"detail": f"Internal server error (ref {error_id}).", "error_id": error_id},
            status_code=500,
        )

    app.include_router(health.router)
    protected = [Depends(require_api_key)]
    for router in (workspaces.router, agents.router, mcp.router, deploy.router, logs.router):
        app.include_router(router, dependencies=protected)
    # The WebSocket authenticates inside the handler (browsers cannot send
    # an Authorization header on a WebSocket handshake).
    app.include_router(ws.router)
    app.state.agentsphere_pool = None
    app.state.agentsphere_graph = None
    return app


app = create_app()
