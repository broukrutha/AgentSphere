"""What a saved checkpoint says about a run.

The graph's checkpoint is the only thing that outlives a tab, a socket or a
restart, so everything the UI shows for a reopened workspace is worked out
here: which steps ran, how the run ended, and what it is waiting for.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re

from core.agents import AGENT_REGISTRY
from core.graph import HITL_NODES
from core.state import is_skipped

INTERRUPTED = "The backend stopped while this run was working. You can continue from this step."


def title(node: str) -> str:
    return node.replace("_", " ").title()


# --- What the run waits for ---------------------------------------------------

def tool_interrupts(snapshot) -> dict:
    """Node name -> the tool call it asks permission for. Empty when the pause
    is a plain one in front of a gated agent."""
    out = {}
    for task in getattr(snapshot, "tasks", None) or []:
        for it in getattr(task, "interrupts", None) or []:
            out[task.name] = it.value
    return out


def approval_id(snapshot) -> str:
    """Identify the question across tabs, reconnects and successive tool pauses."""
    checkpoint = (getattr(snapshot, "config", None) or {}).get("configurable", {}).get("checkpoint_id")
    question = [checkpoint, snapshot.next, tool_interrupts(snapshot)]
    return hashlib.sha256(json.dumps(question, sort_keys=True).encode()).hexdigest()


def task_errors(snapshot) -> dict[str, str]:
    """Node name -> why it failed, for the step the run broke down in."""
    return {
        task.name: _plain_error(task.error)
        for task in (getattr(snapshot, "tasks", None) or [])
        # When one agent of a parallel step fails, the others are cancelled and
        # saved with that as their error. They are not why the run failed.
        if getattr(task, "error", None) and not _is_cancelled(task.error)
    }


def _is_cancelled(error) -> bool:
    return isinstance(error, asyncio.CancelledError) or str(error).startswith("CancelledError(")


def _plain_error(error) -> str:
    """The message of an error. Checkpointers store its repr."""
    if isinstance(error, BaseException):
        return str(error)[:500]
    text = str(error)
    match = re.match(r"^\w+\((['\"])(.*)\1,?\)$", text, re.DOTALL)
    return (match.group(2) if match else text)[:500]


def gates(graph) -> set[str]:
    """Agents that only start once you allow them."""
    return set(getattr(graph, "interrupt_before_nodes", HITL_NODES) or [])


def has_pending_approval(graph, snapshot) -> bool:
    """True only when the checkpoint is paused for a human decision. A run that
    crashed (task has an error) is NOT pending, so the user can start over."""
    if task_errors(snapshot):
        return False
    if tool_interrupts(snapshot):
        return True
    return bool(set(snapshot.next or []) & gates(graph))


def gated_nodes(graph, snapshot) -> set[str]:
    """Nodes in a paused step that actually need a decision. A gated agent
    pauses its whole parallel step, so the others are only waiting."""
    # Tool interrupts happen inside a step which has already passed its
    # entry gate. Its siblings must not be presented for permission again.
    return set(tool_interrupts(snapshot)) or (set(snapshot.next or []) & gates(graph))


# --- How it stands --------------------------------------------------------------

def outcome(graph, snapshot) -> str:
    """idle, paused, error, completed or cancelled."""
    values = (getattr(snapshot, "values", None) or {}) if snapshot else {}
    waiting = list(snapshot.next or []) if snapshot else []
    if waiting and has_pending_approval(graph, snapshot):
        return "paused"
    if waiting:
        # Planning failed: the run before it is still what this workspace holds.
        if waiting == ["orchestrator"] and values.get("final_artifact"):
            return "completed"
        return "error"
    if values.get("final_artifact"):
        return "completed"
    return "cancelled" if values.get("execution_plan") else "idle"


def step_of(values: dict) -> int:
    """The 1-indexed plan step the run is in."""
    return len(values.get("execution_plan") or []) - len(values.get("execution_queue") or [])


def _places(plan: list) -> dict[str, list[int]]:
    """Agent -> the 1-indexed plan steps it works in, in order.

    execution_plan keeps the plan exactly as made (parallel steps are lists),
    while execution_queue is emptied by the router as the run goes on."""
    places: dict[str, list[int]] = {}
    for index, step in enumerate(plan or [], start=1):
        for name in step if isinstance(step, list) else [step]:
            if isinstance(name, str):
                places.setdefault(name, []).append(index)
    return places


def timeline_of(graph, snapshot, status: str) -> list[dict]:
    """Every step so far. An agent that works twice gets an id of its own for
    the second time ("coder__1"), the same way the live UI names it."""
    values = snapshot.values or {}
    plan = values.get("execution_plan") or []
    places = _places(plan)
    calls: dict[str, int] = {}

    def entry(node: str, state: str, **extra) -> dict:
        call = calls.get(node, 0)
        calls[node] = call + 1
        steps = places.get(node) or []
        kind = node if node in ("orchestrator", "merger") else "specialist"
        depth = 0 if kind == "orchestrator" else len(plan) + 1 if kind == "merger" else (
            steps[min(call, len(steps) - 1)] if steps else call + 1)
        return {"id": f"{node}__{call}" if call else node, "label": title(node), "kind": kind,
                "status": state, "depth": depth, **extra}

    out = []
    waiting = list(snapshot.next or []) if status in ("paused", "error") else []
    if plan or values.get("orchestrator_reasoning"):
        out.append(entry("orchestrator", "completed", model=values.get("orchestrator_model", "")))

    names = values.get("specialist_name") or []
    outputs = values.get("specialist_output") or []
    details: dict[str, list[dict]] = {}
    for item in values.get("agent_meta") or []:
        if isinstance(item, dict):
            details.setdefault(item.get("agent", ""), []).append(item)
    for index, name in enumerate(names):
        skipped = is_skipped(outputs[index] if index < len(outputs) else "")
        # A denied step never ran, so it has no details of its own.
        meta = {} if skipped or not details.get(name) else details[name].pop(0)
        out.append(entry(name, "skipped" if skipped else "completed", gated=False, owner=None,
                         model=meta.get("model", ""), sources=meta.get("sources", []),
                         latency_ms=meta.get("latency_ms", 0)))

    errors = task_errors(snapshot)
    tools = tool_interrupts(snapshot)
    gated = gated_nodes(graph, snapshot) if status == "paused" else set()
    for node in waiting:
        if node not in AGENT_REGISTRY and node not in ("orchestrator", "merger"):
            continue
        if node == "orchestrator":
            out.clear()     # planning failed: nothing else belongs to this run
            calls.clear()
        state = "pending" if status == "paused" else (
            "error" if node in errors or not errors else "cancelled")
        out.append(entry(node, state, gated=node in gated, owner="Reviewer" if node in gated else None,
                         tool=tools.get(node)))
    if status == "completed":
        out.append(entry("merger", "completed"))
    return out


def saved_state(graph, snapshot) -> dict:
    """The REHYDRATE_STATE message for a run that is not working right now."""
    values = (snapshot.values if snapshot else None) or {}
    status = outcome(graph, snapshot)
    timeline = timeline_of(graph, snapshot, status) if status != "idle" else []
    failed = next((step["id"] for step in timeline if step["status"] == "error"), None)
    errors = task_errors(snapshot) if status == "error" else {}
    planning_failed = failed == "orchestrator"
    return {
        "type": "REHYDRATE_STATE",
        "status": status,
        "prompt": values.get("user_prompt", ""),
        "failed_node": failed,
        "message": (next(iter(errors.values()), "") or INTERRUPTED) if status == "error" else "",
        "timeline": timeline,
        # Only gated nodes ask for approval; their parallel siblings just wait.
        "approval_id": approval_id(snapshot) if status == "paused" else None,
        "pending_approval_nodes": [step["id"] for step in timeline if step.get("gated")],
        "values": {
            "execution_plan": [] if planning_failed else values.get("execution_plan") or [],
            "agent_tasks": values.get("agent_tasks") or {},
            "final_artifact": values.get("final_artifact", ""),
            "specialist_name": [] if planning_failed else values.get("specialist_name", []),
            "specialist_output": [] if planning_failed else values.get("specialist_output", []),
            "tokens": values.get("total_tokens", 0),
            "latency_ms": values.get("total_latency", 0),
            "agent_meta": values.get("agent_meta", []),
        },
    }


def pending_updates(graph, snapshot) -> list[dict]:
    """The NODE_UPDATE of every node in a paused step."""
    values = snapshot.values or {}
    tools = tool_interrupts(snapshot)
    gated = gated_nodes(graph, snapshot)
    out = []
    for node in snapshot.next or []:
        tool = tools.get(node)
        if tool:
            log = f"wants to run tool {tool.get('tool')}. Awaiting approval."
        elif node in gated:
            log = "Awaiting approval before execution."
        else:
            log = "Waiting for the approval in this parallel step."
        out.append({
            "type": "NODE_UPDATE", "node": node, "status": "pending",
            "owner": "Reviewer" if node in gated else None, "gated": node in gated,
            "log": f"{title(node)} Agent: {log}", "tool": tool, "depth": step_of(values),
        })
    return out
