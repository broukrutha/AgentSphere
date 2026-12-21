"""Liveness / readiness probes (never require authentication)."""

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from core.logs import get_logger

router = APIRouter(tags=["health"])
log = get_logger("health")


@router.get("/")
async def root(request: Request):
    return {"service": "agentsphere-backend", "version": request.app.version, "status": "ok"}


@router.get("/healthz")
async def healthz():
    """Liveness: the process is up and serving requests."""
    return {"status": "ok"}


@router.get("/readyz")
async def readyz(request: Request):
    """Readiness: the database answers and the graph is compiled."""
    pool = getattr(request.app.state, "agentsphere_pool", None)
    graph = getattr(request.app.state, "agentsphere_graph", None)
    if pool is None or graph is None:
        return JSONResponse({"status": "starting"}, status_code=503)
    try:
        async with pool.connection(timeout=5) as conn:
            await conn.execute("SELECT 1")
    except Exception as exc:
        log.warning("Readiness check failed: %s", type(exc).__name__)
        return JSONResponse({"status": "database unavailable"}, status_code=503)
    return {"status": "ready"}
