"""Durable agent telemetry with stable pagination and search."""

from fastapi import APIRouter, Depends, HTTPException, Query

from api.deps import db_pool
from core.security import public_error

router = APIRouter(tags=["logs"])

_SEARCH_COLUMNS = (
    "agent_name",
    "agent_type",
    "COALESCE(workspace_id, '')",
    "COALESCE(thread_id, '')",
    "COALESCE(model, '')",
    "COALESCE(error, '')",
    "metadata::text",
)
# Built from constants only; user input is always a bound parameter.
_SEARCH_WHERE = "WHERE " + " OR ".join(f"{col} ILIKE %s ESCAPE '\\'" for col in _SEARCH_COLUMNS)
_SELECT = """SELECT id, occurred_at, agent_name, agent_type, workspace_id,
                    thread_id, success, latency_ms, tokens, error, model, metadata
             FROM agent_telemetry {where}
             ORDER BY occurred_at DESC, id DESC
             LIMIT %s OFFSET %s"""


def like_pattern(term: str) -> str:
    """Treat % and _ in the user's search literally."""
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


@router.get("/logs")
async def global_logs(
    page: int = Query(1, ge=1, le=100_000),
    page_size: int = Query(25, ge=1, le=100),
    search: str = Query("", max_length=200),
    pool=Depends(db_pool),
):
    term = search.strip()
    where = _SEARCH_WHERE if term else ""
    params: list = [like_pattern(term)] * len(_SEARCH_COLUMNS) if term else []
    offset = (page - 1) * page_size
    try:
        async with pool.connection() as conn:
            cur = await conn.execute(f"SELECT COUNT(*) AS count FROM agent_telemetry {where}", params)
            total = (await cur.fetchone())["count"]
            cur = await conn.execute(_SELECT.format(where=where), params + [page_size, offset])
            items = [dict(row) for row in await cur.fetchall()]
    except Exception as exc:
        raise HTTPException(status_code=500, detail=public_error(exc, context="Loading logs")) from exc
    return {
        "items": items,
        "page": page,
        "page_size": page_size,
        "total": total,
        "pages": (total + page_size - 1) // page_size,
    }
