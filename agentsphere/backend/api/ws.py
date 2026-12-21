"""WebSocket endpoint: one socket per open workspace tab.

Client -> server messages (JSON):
    {"type": "run", "prompt": str, "file_context"?: str,
     "mode"?: "creator" | "modifier", "rerun_target"?: str}
        ("type" may be omitted for backwards compatibility)
    {"action": "approve" | "deny", "interrupt_id"?: str}
        answer one pending approval, or all of them when no id is given
    {"action": "cancel"}
        stop the workspace's running workflow

Server -> client messages: REHYDRATE_STATE, NODE_UPDATE, APPROVAL_REQUIRED,
RUN_FINISHED and NOTICE (see README "WebSocket protocol").
"""

import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from api.workspaces import load_state_payload
from core import config
from core.logs import get_logger
from core.orchestrator import VALID_AGENTS
from core.run_events import build_resume, pending_approvals, title
from core.runs import RunChannel, Subscriber, hub
from core.security import (
    WS_SUBPROTOCOL,
    is_valid_workspace_id,
    origin_allowed,
    websocket_authorized,
)

router = APIRouter()
log = get_logger("api.ws")

CLOSE_POLICY_VIOLATION = 1008
CLOSE_UNAUTHORIZED = 4401
_MODES = ("creator", "modifier")


def validate_run_request(data: dict) -> tuple[dict | None, str | None]:
    """Return (inputs, None) or (None, error message)."""
    prompt = data.get("prompt")
    file_context = data.get("file_context", "") or ""
    mode = data.get("mode", "creator") or "creator"
    rerun_target = data.get("rerun_target", "") or ""
    if not isinstance(prompt, str) or not prompt.strip():
        return None, "A non-empty prompt is required."
    if len(prompt) > config.max_prompt_chars():
        return None, f"Prompt is too long (max {config.max_prompt_chars()} characters)."
    if not isinstance(file_context, str):
        return None, "file_context must be a string."
    if len(file_context) > config.max_file_context_chars():
        return None, (
            f"Attached file context is too large (max {config.max_file_context_chars()} characters)."
        )
    if mode not in _MODES:
        return None, "mode must be 'creator' or 'modifier'."
    if not isinstance(rerun_target, str) or (rerun_target and rerun_target not in VALID_AGENTS):
        return None, "rerun_target must be one of the registered agents."
    return {
        "user_prompt": prompt,
        "file_context": file_context,
        "mode": mode,
        "rerun_target": rerun_target,
        "agent_tasks": {},
    }, None


async def _start_new_run(channel: RunChannel, graph, sub: Subscriber, data: dict) -> None:
    inputs, problem = validate_run_request(data)
    if problem:
        await channel.notice(problem, "error", only=sub)
        await sub.send({"type": "RUN_FINISHED", "status": "rejected", "error": problem})
        return
    inputs["workspace_id"] = channel.workspace_id

    async with channel.start_lock:
        if channel.busy:
            await channel.notice("A run is already in progress for this workspace.", "warning", only=sub)
            return
        # A run paused for approval must be approved/denied first; a new
        # prompt would otherwise silently discard the paused work.
        snapshot = await graph.aget_state(channel.config)
        approvals = pending_approvals(snapshot) if snapshot else []
        if approvals:
            await channel.notice(
                "This workspace is waiting for approval. Approve or deny it before starting a new run.",
                "warning",
                only=sub,
            )
            await channel.announce_approvals(approvals, only=sub)
            await sub.send({"type": "RUN_FINISHED", "status": "awaiting_approval", "error": None})
            return

        channel.reset_progress()
        await channel.broadcast(
            {
                "type": "NODE_UPDATE",
                "node": "orchestrator",
                "status": "running",
                "log": (
                    f"Orchestrator Agent: Modifier mode — re-running '{inputs['rerun_target'] or '?'}' "
                    "directly, no planning call."
                    if inputs["mode"] == "modifier"
                    else "Orchestrator Agent: Planning the execution sequence..."
                ),
            }
        )
        channel.start(channel.execute(graph, inputs, new_run=True))
        hub.watch(channel)


async def _resolve_approval(channel: RunChannel, graph, sub: Subscriber, data: dict) -> None:
    approved = data.get("action") == "approve"
    interrupt_id = data.get("interrupt_id")
    if interrupt_id is not None and not isinstance(interrupt_id, str):
        await channel.notice("interrupt_id must be a string.", "error", only=sub)
        return

    async with channel.start_lock:
        if channel.busy:
            await channel.notice("A run is already in progress for this workspace.", "warning", only=sub)
            return
        snapshot = await graph.aget_state(channel.config)
        approvals = pending_approvals(snapshot) if snapshot else []
        if not approvals:
            await channel.notice("Nothing is currently awaiting approval.", "warning", only=sub)
            await sub.send({"type": "RUN_FINISHED", "status": "completed", "error": None})
            return
        command, selected = build_resume(approvals, approved, interrupt_id)
        if command is None:
            await channel.notice("That approval request is no longer pending.", "warning", only=sub)
            await channel.announce_approvals(approvals, only=sub)
            return

        for item in selected:
            who = title(item["node"])
            if item["kind"] == "tool":
                text = (
                    f"{who} Agent: Tool {item['tool']} approved, resuming..."
                    if approved
                    else f"{who} Agent: Tool {item['tool']} denied, continuing without it..."
                )
            else:
                text = (
                    f"{who} Agent: Approved, resuming..."
                    if approved
                    else f"{who} Agent: Denied by reviewer, skipping..."
                )
            await channel.broadcast(
                {
                    "type": "NODE_UPDATE",
                    "node": item["node"],
                    "status": "running",
                    "log": text,
                    "depth": max(channel.depth - 1, 1),
                }
            )
        channel.start(channel.execute(graph, command, new_run=False))
        hub.watch(channel)


@router.websocket("/ws/{workspace_id}")
async def workspace_socket(websocket: WebSocket, workspace_id: str):
    if not origin_allowed(websocket.headers.get("origin")):
        log.warning("Rejected WebSocket from disallowed origin.")
        await websocket.close(code=CLOSE_POLICY_VIOLATION)
        return

    offered = list(websocket.scope.get("subprotocols") or [])
    subprotocol = WS_SUBPROTOCOL if WS_SUBPROTOCOL in offered else None
    await websocket.accept(subprotocol=subprotocol)

    if not websocket_authorized(websocket.headers, offered):
        await websocket.close(code=CLOSE_UNAUTHORIZED, reason="unauthorized")
        return
    if not is_valid_workspace_id(workspace_id):
        await websocket.close(code=CLOSE_POLICY_VIOLATION, reason="invalid workspace id")
        return

    graph = getattr(websocket.app.state, "agentsphere_graph", None)
    if graph is None:
        await websocket.close(code=1013, reason="backend not ready")
        return

    channel = hub.channel(workspace_id)
    sub = Subscriber(websocket)
    channel.subscribers.add(sub)
    try:
        try:
            await sub.send(await load_state_payload(graph, workspace_id))
        except Exception:
            log.exception("Rehydration failed for a workspace")
            await channel.notice("Could not load the saved workspace state.", "error", only=sub)
        if channel.busy:
            await channel.notice("A run is in progress; live updates will continue here.", only=sub)

        while True:
            try:
                raw = await websocket.receive_text()
            except WebSocketDisconnect:
                break
            except RuntimeError:
                # Starlette raises RuntimeError after a disconnect message.
                break
            try:
                data = json.loads(raw)
                if not isinstance(data, dict):
                    raise ValueError("message must be a JSON object")
            except ValueError:
                await channel.notice("Ignored a malformed message.", "error", only=sub)
                continue

            action = data.get("action") or data.get("type")
            if action in ("approve", "deny"):
                await _resolve_approval(channel, graph, sub, data)
            elif action == "cancel":
                if channel.busy:
                    channel.task.cancel()
                else:
                    await channel.notice("No run is in progress.", only=sub)
            elif action in (None, "run") and "prompt" in data:
                await _start_new_run(channel, graph, sub, data)
            elif action == "ping":
                await sub.send({"type": "PONG"})
            else:
                await channel.notice("Unknown message type.", "error", only=sub)
    finally:
        channel.subscribers.discard(sub)
        hub.release(channel)
