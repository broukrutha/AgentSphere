"""Shared FastAPI dependencies."""

from fastapi import HTTPException, Request
from psycopg_pool import AsyncConnectionPool


def db_pool(request: Request) -> AsyncConnectionPool:
    pool = getattr(request.app.state, "agentsphere_pool", None)
    if pool is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")
    return pool


def graph(request: Request):
    compiled = getattr(request.app.state, "agentsphere_graph", None)
    if compiled is None:
        raise HTTPException(status_code=503, detail="Database not ready yet.")
    return compiled
