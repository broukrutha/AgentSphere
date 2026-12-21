"""Agent registry endpoints: per-specialist prompt, model, temperature, tools."""

import json

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from api.deps import db_pool
from core.agents import AGENT_REGISTRY
from core.common import is_supported_model
from core.mcp_client import get_mcp

router = APIRouter(tags=["agents"])

MAX_SYSTEM_PROMPT_CHARS = 20_000


class AgentUpdate(BaseModel):
    system_prompt: str = Field(min_length=1, max_length=MAX_SYSTEM_PROMPT_CHARS)
    model: str = Field(min_length=1, max_length=200)
    temperature: float = Field(ge=0, le=2)
    tools: list[str] = Field(default_factory=list, max_length=64)


@router.get("/agents")
async def list_agents(pool=Depends(db_pool)):
    async with pool.connection() as conn:
        cur = await conn.execute(
            """
            SELECT id, system_prompt, model, temperature, tools, enabled, updated_at
            FROM agent_registry WHERE enabled = TRUE ORDER BY id
            """
        )
        return {"agents": [dict(row) for row in await cur.fetchall()]}


@router.put("/agents/{agent_id}")
async def update_agent(agent_id: str, payload: AgentUpdate, pool=Depends(db_pool)):
    if agent_id not in AGENT_REGISTRY:
        raise HTTPException(status_code=404, detail="Agent not found.")

    # The backend only talks to Groq. Reject other providers explicitly
    # instead of silently running a different model than the one shown.
    if not is_supported_model(payload.model):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported model {payload.model!r}. Use a Groq model id, e.g. "
                "'groq:openai/gpt-oss-120b' or 'groq:llama-3.3-70b-versatile'."
            ),
        )

    # Only allow tools that are actually exposed by a connected MCP server.
    tools = list(dict.fromkeys(payload.tools))
    unknown = [t for t in tools if get_mcp().get(t) is None]
    if unknown:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown or disconnected MCP tools: {unknown}",
        )

    async with pool.connection() as conn:
        cur = await conn.execute(
            """
            UPDATE agent_registry
            SET system_prompt = %s, model = %s, temperature = %s,
                tools = %s::jsonb, updated_at = NOW()
            WHERE id = %s AND enabled = TRUE
            RETURNING id, system_prompt, model, temperature, tools, enabled, updated_at
            """,
            (payload.system_prompt, payload.model.strip(), payload.temperature, json.dumps(tools), agent_id),
        )
        row = await cur.fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Agent not found.")
    return dict(row)
