"""The AgentSphere LangGraph: supervisor (orchestrator) -> router -> specialists -> merger.

    START -> orchestrator -> router -+-> <specialist>            -> router -> ...
                                     +-> Send(a), Send(b), ...   -> router (barrier)
                                     +-> merger -> END

Human-in-the-loop uses LangGraph *dynamic* interrupts (``interrupt()``)
rather than static ``interrupt_before`` breakpoints:

* a specialist listed in HITL_NODES asks for approval as its first step, so
  in a parallel batch only that branch pauses; its siblings finish and their
  results are kept;
* denying a node records a "skipped" output for that node only (the old
  ``aupdate_state(as_node=...)`` approach silently dropped every sibling in
  the same batch);
* MCP tool calls that are not read-only raise their own interrupts inside
  ``run_with_tools`` (see core/common.py).
"""

import asyncio
import time
from typing import Iterable, List, Optional, Union

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph
from langgraph.types import RetryPolicy, Send, interrupt

try:
    from langgraph.errors import GraphBubbleUp
except ImportError:  # older LangGraph versions
    from langgraph.errors import GraphInterrupt as GraphBubbleUp

from core import config
from core.agents import AGENT_DEFAULTS, AGENT_REGISTRY, apply_boundary
from core.common import AgentExecutionError
from core.merger import run_merger
from core.orchestrator import MODEL_ID as ORCHESTRATOR_MODEL_ID
from core.orchestrator import (
    VALID_AGENTS,
    build_modifier_queue,
    run_orchestrator,
)
from core.registry import (
    load_agent_config,
    load_all_agent_tools,
    load_enabled_agent_ids,
    reset_agent_config,
    set_agent_config,
)
from core.state import RESET, WorkspaceState
from core.telemetry import record_agent_result

_registry_keys = set(AGENT_REGISTRY.keys())
_valid_agent_keys = set(VALID_AGENTS)
if _registry_keys != _valid_agent_keys:
    raise RuntimeError(
        "AGENT_REGISTRY (core/agents) and VALID_AGENTS (core/orchestrator.py) are out of sync.\n"
        f"  In AGENT_REGISTRY only: {sorted(_registry_keys - _valid_agent_keys)}\n"
        f"  In VALID_AGENTS only:   {sorted(_valid_agent_keys - _registry_keys)}"
    )

SKIPPED_BY_REVIEWER = "[Skipped — denied by reviewer before execution]"
MAX_APPROVAL_TASK_CHARS = 2000

# Kept for backwards compatibility; the live value comes from HITL_NODES.
HITL_NODES = config.hitl_nodes()

# Transient failures (rate limits after the SDK's own retries, dropped
# connections, a suspended database) get one more attempt at graph level.
NODE_RETRY_POLICY = RetryPolicy(
    max_attempts=2,
    initial_interval=2.0,
    retry_on=lambda exc: bool(getattr(exc, "transient", False)),
)


def _as_execution_error(exc: Exception, node_name: str) -> AgentExecutionError:
    """Normalize node failures and preserve the node that actually failed."""
    if isinstance(exc, AgentExecutionError):
        exc.node_name = exc.node_name or node_name
        return exc
    if isinstance(exc, asyncio.TimeoutError):
        return AgentExecutionError(
            f"{node_name} timed out after {config.node_timeout_seconds():.0f}s (NODE_TIMEOUT_SECONDS).",
            node_name=node_name,
        )
    return AgentExecutionError.from_exception(exc, node_name)


def _is_approved(decision) -> bool:
    return isinstance(decision, dict) and decision.get("approved") is True


async def orchestrator_node(state: WorkspaceState):
    """Plan a normal run or construct a direct single-agent modifier run."""

    # Modifier mode bypasses the planning LLM completely.
    if state.get("mode") == "modifier":
        rerun_target = state.get("rerun_target", "")
        execution_queue, agent_tasks, reasoning = build_modifier_queue(
            rerun_target, state.get("user_prompt", "")
        )

        # Fall back to the previous run's base if the last run never finished.
        previous_artifact = state.get("final_artifact") or state.get("base_artifact") or ""
        file_context = state.get("file_context", "")

        if previous_artifact and previous_artifact.strip() not in file_context:
            marker = "--- Previous final artifact (this is what you are editing) ---"
            file_context = (
                f"{file_context}\n\n{marker}\n{previous_artifact}"
                if file_context
                else f"{marker}\n{previous_artifact}"
            )

        return {
            "execution_queue": execution_queue,
            "execution_plan": execution_queue,
            "agent_tasks": agent_tasks,
            "orchestrator_reasoning": reasoning,
            "file_context": file_context,
            "base_artifact": previous_artifact,
            "specialist_output": [RESET],
            "specialist_name": [RESET],
            "final_artifact": "",
            "total_tokens": (RESET, 0),
            "total_latency": (RESET, 0),
            "event_logs": [RESET, f"Orchestrator (modifier mode): {reasoning}"],
            "tool_calls": [RESET],
        }

    started_at = time.perf_counter()
    try:
        enabled_agents = await load_enabled_agent_ids()
        agent_tools = await load_all_agent_tools()
        result, execution_queue, agent_tasks, reasoning = await asyncio.wait_for(
            run_orchestrator(
                state["user_prompt"],
                state.get("file_context", ""),
                agent_tools or None,
                enabled_agents,
            ),
            timeout=config.node_timeout_seconds(),
        )
    except Exception as exc:
        await record_agent_result(
            agent_name="orchestrator",
            workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"),
            success=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
            error=str(exc),
            metadata={"mode": state.get("mode", "normal")},
        )
        raise _as_execution_error(exc, "orchestrator") from exc

    await record_agent_result(
        agent_name="orchestrator",
        workspace_id=state.get("workspace_id"),
        thread_id=state.get("workspace_id"),
        success=True,
        latency_ms=result.latency_ms,
        tokens=result.tokens,
        model=ORCHESTRATOR_MODEL_ID,
        metadata={
            "mode": state.get("mode", "normal"),
            "queue": execution_queue,
            "tokens_estimated": result.tokens_estimated,
        },
    )

    logs = [
        RESET,
        f"Orchestrator planned sequence {execution_queue}: {reasoning}",
    ]
    if result.truncated:
        logs.append("Warning: orchestrator response looked truncated (hit max_tokens).")

    return {
        "execution_queue": execution_queue,
        "execution_plan": execution_queue,
        "agent_tasks": agent_tasks,
        "orchestrator_reasoning": reasoning,
        "base_artifact": "",
        "specialist_output": [RESET],
        "specialist_name": [RESET],
        "final_artifact": "",
        "total_tokens": (RESET, result.tokens),
        "total_latency": (RESET, result.latency_ms),
        "event_logs": logs,
        "tool_calls": [RESET],
    }


def router_node(state: WorkspaceState):
    """Pop the next sequential step or parallel batch from the queue."""
    queue = list(state.get("execution_queue", []))

    if not queue:
        return {
            "next_agent": "merger",
            "execution_queue": queue,
            "event_logs": ["Router: queue empty, routing to merger."],
        }

    next_step = queue.pop(0)

    log_msg = (
        f"Router: spinning up parallel batch {next_step}. {len(queue)} step(s) remaining."
        if isinstance(next_step, list)
        else f"Router: popped '{next_step}'. {len(queue)} step(s) remaining."
    )

    return {
        "next_agent": next_step,
        "execution_queue": queue,
        "event_logs": [log_msg],
    }


def _make_specialist_node(agent_name: str, run_fn, requires_approval: bool):
    """Wrap a registered specialist: optional human approval, live registry
    config, timeout, telemetry and error normalisation."""

    async def _node(state: WorkspaceState):
        delegated_task = (state.get("agent_tasks") or {}).get(agent_name)

        if requires_approval:
            decision = interrupt(
                {
                    "type": "node_approval",
                    "node": agent_name,
                    "task": (delegated_task or state.get("user_prompt", ""))[:MAX_APPROVAL_TASK_CHARS],
                }
            )
            if not _is_approved(decision):
                await record_agent_result(
                    agent_name=agent_name,
                    workspace_id=state.get("workspace_id"),
                    thread_id=state.get("workspace_id"),
                    success=False,
                    error="Denied by reviewer before execution.",
                    metadata={"decision": "denied"},
                )
                return {
                    "specialist_output": [SKIPPED_BY_REVIEWER],
                    "specialist_name": [agent_name],
                    "event_logs": [f"Specialist '{agent_name}' was denied by the reviewer."],
                }

        config_token = None
        model_name = None
        temperature = None
        started_at = time.perf_counter()
        try:
            agent_config = await load_agent_config(agent_name) or {}
            defaults = AGENT_DEFAULTS.get(agent_name, {})

            # Always enforce the right boundary, even when the registry row is
            # missing or still holds an older boundary text.
            base_prompt = agent_config.get("system_prompt") or defaults.get("system_prompt", "")
            agent_config = {**agent_config, "system_prompt": apply_boundary(agent_name, base_prompt)}
            model_name = agent_config.get("model") or defaults.get("model")
            temperature = agent_config.get("temperature", defaults.get("temperature"))
            config_token = set_agent_config(agent_config)

            # Each parallel branch receives its own state copy via Send.
            specialist_state = dict(state)
            specialist_state["user_prompt"] = delegated_task or state.get("user_prompt", "")
            result = await asyncio.wait_for(run_fn(specialist_state), timeout=config.node_timeout_seconds())
        except GraphBubbleUp:
            # A human-approval pause (interrupt) is not a failure: let LangGraph handle it.
            raise
        except Exception as exc:
            await record_agent_result(
                agent_name=agent_name,
                workspace_id=state.get("workspace_id"),
                thread_id=state.get("workspace_id"),
                success=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
                error=str(exc),
                model=model_name,
            )
            raise _as_execution_error(exc, agent_name) from exc
        finally:
            if config_token is not None:
                reset_agent_config(config_token)

        logs = [f"Specialist '{agent_name}' completed its task."]
        if result.truncated:
            logs.append(f"Warning: '{agent_name}' output looked truncated (hit max_tokens).")

        await record_agent_result(
            agent_name=agent_name,
            workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"),
            success=True,
            latency_ms=result.latency_ms,
            tokens=result.tokens,
            model=model_name,
            metadata={
                "truncated": result.truncated,
                "temperature": temperature,
                "tool_calls": result.tool_calls,
                "tokens_estimated": result.tokens_estimated,
            },
        )

        return {
            "specialist_output": [result.artifact],
            "specialist_name": [agent_name],
            "total_tokens": result.tokens,
            "total_latency": result.latency_ms,
            "event_logs": logs,
            "tool_calls": result.tool_calls,
        }

    _node.__name__ = f"{agent_name}_node"
    return _node


async def merger_node(state: WorkspaceState):
    """Run the final deterministic merger after the execution queue has drained."""
    started_at = time.perf_counter()
    try:
        result = await run_merger(state)
    except Exception as exc:
        await record_agent_result(
            agent_name="merger",
            workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"),
            success=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
            error=str(exc),
        )
        raise _as_execution_error(exc, "merger") from exc

    await record_agent_result(
        agent_name="merger",
        workspace_id=state.get("workspace_id"),
        thread_id=state.get("workspace_id"),
        success=True,
        latency_ms=result.latency_ms,
        tokens=result.tokens,
        model="programmatic",
        metadata={"truncated": result.truncated},
    )

    logs = ["Merger formatted the final artifact."]
    if result.truncated:
        logs.append("Warning: a specialist output looked truncated (unclosed code block).")

    return {
        "final_artifact": result.artifact,
        "total_tokens": result.tokens,
        "total_latency": result.latency_ms,
        "event_logs": logs,
    }


def route_from_router(state: WorkspaceState) -> Union[str, List[Send]]:
    """Single step -> that node. Parallel batch -> one Send per agent, so every
    branch runs concurrently in the same superstep with its own state copy."""
    next_step = state["next_agent"]

    if isinstance(next_step, list):
        names = [n for n in next_step if n in AGENT_REGISTRY]
        if not names:
            return "merger"
        if len(names) == 1:
            return names[0]
        return [Send(name, state) for name in names]

    return next_step if next_step in AGENT_REGISTRY else "merger"


def build_workflow(hitl_nodes: Optional[Iterable[str]] = None) -> StateGraph:
    """Build the (uncompiled) graph. ``hitl_nodes`` defaults to HITL_NODES."""
    approval_required = set(config.hitl_nodes() if hitl_nodes is None else hitl_nodes)
    unknown = approval_required - set(AGENT_REGISTRY)
    if unknown:
        raise ValueError(f"HITL_NODES contains unknown agents: {sorted(unknown)}")

    workflow = StateGraph(WorkspaceState)
    workflow.add_node("orchestrator", orchestrator_node, retry_policy=NODE_RETRY_POLICY)
    workflow.add_node("router", router_node)
    workflow.add_node("merger", merger_node)

    for name, fn in AGENT_REGISTRY.items():
        workflow.add_node(
            name,
            _make_specialist_node(name, fn, name in approval_required),
            retry_policy=NODE_RETRY_POLICY,
        )

    workflow.add_edge(START, "orchestrator")
    workflow.add_edge("orchestrator", "router")
    workflow.add_conditional_edges(
        "router",
        route_from_router,
        {**{name: name for name in AGENT_REGISTRY}, "merger": "merger"},
    )
    # Every branch of a parallel batch finishes in the same superstep, so the
    # router runs exactly once after ALL of them are done (natural barrier).
    for name in AGENT_REGISTRY:
        workflow.add_edge(name, "router")
    workflow.add_edge("merger", END)
    return workflow


def compile_graph(
    checkpointer: Optional[BaseCheckpointSaver] = None,
    hitl_nodes: Optional[Iterable[str]] = None,
) -> CompiledStateGraph:
    """Compile the workflow. ``hitl_nodes=[]`` runs every specialist without
    human approval (useful for local tests); ``None`` reads HITL_NODES."""
    return build_workflow(hitl_nodes).compile(checkpointer=checkpointer)
