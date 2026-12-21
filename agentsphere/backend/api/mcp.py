"""MCP server management. Registering a server can spawn a process (stdio)
or make the backend call a URL (http), so every payload passes the policy
checks in core/security.py before it is stored or connected."""

import json
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, Field

from api.deps import db_pool
from core.mcp_client import get_mcp
from core.security import mcp_config_problems

router = APIRouter(tags=["mcp"])

# No underscores: "__" is the separator in qualified tool names.
SERVER_NAME_PATTERN = r"^[a-z][a-z0-9]*$"
ServerName = Path(pattern=SERVER_NAME_PATTERN, max_length=40)


class McpServerIn(BaseModel):
    name: str = Field(pattern=SERVER_NAME_PATTERN, max_length=40)
    transport: Literal["stdio", "http"]
    command: str | None = Field(default=None, max_length=64)
    args: list[str] = Field(default_factory=list, max_length=64)
    url: str | None = Field(default=None, max_length=2048)
    env_vars: list[str] = Field(default_factory=list, max_length=32)  # NAMES, not values
    auth_env: str | None = Field(default=None, max_length=128)  # NAME of a bearer-token env var
    enabled: bool = True


@router.get("/mcp/servers")
async def list_mcp_servers(pool=Depends(db_pool)):
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT * FROM mcp_servers ORDER BY name")
        rows = [dict(r) for r in await cur.fetchall()]
    mcp = get_mcp()
    for r in rows:
        r["status"] = mcp.status.get(r["name"], "disabled" if not r["enabled"] else "disconnected")
    return {"servers": rows}


@router.post("/mcp/servers")
async def upsert_mcp_server(payload: McpServerIn, pool=Depends(db_pool)):
    cfg = payload.model_dump()
    # Fields that do not belong to the chosen transport are dropped rather
    # than stored, so a later transport switch cannot resurrect them.
    if payload.transport == "http":
        cfg.update(command=None, args=[], env_vars=[])
    else:
        cfg.update(url=None, auth_env=None)
    problems = await mcp_config_problems(cfg)
    if problems:
        raise HTTPException(status_code=400, detail=" ".join(problems))

    async with pool.connection() as conn:
        cur = await conn.execute(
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
            (
                cfg["name"],
                cfg["transport"],
                cfg["command"],
                json.dumps(cfg["args"]),
                cfg["url"],
                json.dumps(cfg["env_vars"]),
                cfg["auth_env"],
                cfg["enabled"],
            ),
        )
        row = dict(await cur.fetchone())

    mcp = get_mcp()
    if payload.enabled:
        await mcp.connect(row)
    else:
        await mcp.disconnect(payload.name)
    row["status"] = mcp.status.get(payload.name, "disabled")
    return row


@router.delete("/mcp/servers/{name}")
async def delete_mcp_server(name: str = ServerName, pool=Depends(db_pool)):
    async with pool.connection() as conn:
        await conn.execute("DELETE FROM mcp_servers WHERE name = %s", (name,))
    await get_mcp().disconnect(name)
    return {"status": "deleted", "name": name}


@router.post("/mcp/servers/{name}/reconnect")
async def reconnect_mcp_server(name: str = ServerName, pool=Depends(db_pool)):
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT * FROM mcp_servers WHERE name = %s", (name,))
        row = await cur.fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Server not found.")
    await get_mcp().connect(dict(row))
    return {"name": name, "status": get_mcp().status.get(name, "unknown")}


@router.get("/mcp/tools")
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
