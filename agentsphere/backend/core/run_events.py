"""Pure helpers that turn LangGraph checkpoint snapshots into the payloads
the frontend understands (REHYDRATE_STATE, approval requests) and turn
approval decisions back into ``Command(resume=...)`` values.

Kept free of FastAPI and I/O so they can be unit-tested in isolation.
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Optional

from langgraph.types import Command

GRAPH_NODES_FIXED = ("orchestrator", "router", "merger")


def title(node: str) -> str:
    return node.replace("_", " ").title()


def run_config(workspace_id: str, recursion_limit: int) -> dict:
    return {
        "configurable": {"thread_id": workspace_id},
        "recursion_limit": recursion_limit,
        # Picked up by LangSmith (LANGSMITH_TRACING=true) and any other
        # LangChain callback handler for observability.
        "run_name": "agentsphere.workflow",
        "tags": ["agentsphere"],
        "metadata": {"workspace_id": workspace_id},
    }


def depths_from_plan(plan: Iterable[Any] | None) -> dict[str, int]:
    """Map each specialist to the 1-indexed stage it ran in, using the
    orchestrator's execution_plan (which, unlike execution_queue, is never
    consumed). Lets rehydration rebuild the real fan-out/sequential shape."""
    depths: dict[str, int] = {}
    for i, step in enumerate(plan or []):
        for name in step if isinstance(step, list) else [step]:
            if isinstance(name, str):
                depths[name] = i + 1
    return depths


def pending_approvals(snapshot: Any) -> list[dict]:
    """Every open human-approval request in a paused checkpoint.

    A task that crashed (has an error) is not waiting for a human, so its
    interrupts are ignored and the user can start a new run.
    """
    approvals: list[dict] = []
    for task in getattr(snapshot, "tasks", None) or []:
        if getattr(task, "error", None):
            continue
        for item in getattr(task, "interrupts", None) or []:
            value = item.value if isinstance(getattr(item, "value", None), dict) else {}
            is_tool = value.get("type") == "tool_approval"
            approvals.append(
                {
                    "interrupt_id": getattr(item, "id", None),
                    "node": value.get("node") or task.name,
                    "kind": "tool" if is_tool else "node",
                    "tool": value.get("tool") if is_tool else None,
                    "arguments": value.get("arguments") if is_tool else None,
                    "task": value.get("task") if not is_tool else None,
                    "fingerprint": value.get("fingerprint") if is_tool else None,
                }
            )
    return approvals


def has_pending_approval(snapshot: Any) -> bool:
    return bool(pending_approvals(snapshot))


def build_resume(
    approvals: list[dict], approved: bool, interrupt_id: Optional[str] = None
) -> tuple[Optional[Command], list[dict]]:
    """Resume value answering the selected approvals by interrupt id.

    Without ``interrupt_id`` every open request gets the same decision.
    Requests that are not answered stay pending (LangGraph re-raises them).
    Tool approvals echo the fingerprint of the exact call they approve.
    """
    selected = [
        a
        for a in approvals
        if a.get("interrupt_id") and (interrupt_id is None or a["interrupt_id"] == interrupt_id)
    ]
    if not selected:
        return None, []
    resume = {}
    for a in selected:
        decision: dict[str, Any] = {"approved": approved}
        if a.get("fingerprint"):
            decision["fingerprint"] = a["fingerprint"]
        resume[a["interrupt_id"]] = decision
    return Command(resume=resume), selected


def approval_log(approval: dict) -> str:
    who = title(approval["node"])
    if approval["kind"] == "tool":
        args = json.dumps(approval.get("arguments"), default=str)
        if len(args) > 300:
            args = args[:300] + "…"
        return f"{who} Agent: wants to run tool {approval.get('tool')} with {args}. Awaiting approval."
    return f"{who} Agent: Awaiting approval before execution."


def _unique_id(node: str, seen: dict[str, int]) -> str:
    count = seen.get(node, 0)
    seen[node] = count + 1
    return node if count == 0 else f"{node}__{count}"


def rehydrate_payload(snapshot: Any) -> dict:
    vals = (getattr(snapshot, "values", None) if snapshot else None) or {}
    names = vals.get("specialist_name", []) or []
    if isinstance(names, str):
        names = [s.strip() for s in names.split(",") if s.strip()]
    outputs = vals.get("specialist_output", []) or []

    plan = vals.get("execution_plan") or vals.get("execution_queue") or []
    depth_by_name = depths_from_plan(plan)
    approvals = pending_approvals(snapshot) if snapshot else []
    pending_nodes = list(dict.fromkeys(a["node"] for a in approvals))

    timeline: list[dict] = []
    seen: dict[str, int] = {}
    if vals.get("orchestrator_reasoning") or plan:
        timeline.append(
            {
                "id": "orchestrator",
                "label": "Orchestrator",
                "kind": "orchestrator",
                "status": "completed",
                "depth": 0,
            }
        )

    for i, name in enumerate(names):
        timeline.append(
            {
                "id": _unique_id(name, seen),
                "label": title(name),
                "kind": "specialist",
                "status": "completed",
                "depth": depth_by_name.get(name, i + 1),
            }
        )

    for node in pending_nodes:
        existing = next((n for n in timeline if n["id"] == node), None)
        if existing:
            existing.update(status="pending", owner="Reviewer")
            continue
        timeline.append(
            {
                "id": node,
                "label": title(node),
                "kind": "specialist",
                "status": "pending",
                "owner": "Reviewer",
                "depth": depth_by_name.get(node, len(plan) or 1),
            }
        )

    if not pending_nodes and vals.get("final_artifact"):
        max_depth = max((n["depth"] for n in timeline if n["id"] != "orchestrator"), default=0)
        timeline.append(
            {
                "id": "merger",
                "label": "Merger",
                "kind": "merger",
                "status": "completed",
                "depth": max_depth + 1,
            }
        )

    return {
        "type": "REHYDRATE_STATE",
        "timeline": timeline,
        "pending_approval_nodes": pending_nodes,
        "pending_approvals": approvals,
        "values": {
            "execution_plan": plan,
            "final_artifact": vals.get("final_artifact", ""),
            "specialist_name": names,
            "specialist_output": outputs,
            "tokens": vals.get("total_tokens", 0),
            "latency_ms": vals.get("total_latency", 0),
        },
    }
