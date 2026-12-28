import time
from typing import Optional, Union, List

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import StateGraph, START, END
from langgraph.graph.state import CompiledStateGraph
from langgraph.types import Send

try:
    from langgraph.errors import GraphBubbleUp
except ImportError:  # older LangGraph versions
    from langgraph.errors import GraphInterrupt as GraphBubbleUp

from core import events
from core.state import WorkspaceState, RESET, SKIPPED_BY_REVIEWER
from core.common import AgentExecutionError
from core.orchestrator import (
    run_orchestrator,
    VALID_AGENTS,
    build_modifier_queue,
)
from core.merger import run_merger
from core.agents import AGENT_REGISTRY, AGENT_DEFAULTS, apply_boundary
from core.registry import (
    load_agent_config,
    reset_agent_config,
    set_agent_config,
    load_enabled_agent_ids,
    load_all_agent_tools,
)
from core.telemetry import record_agent_result


_registry_keys = set(AGENT_REGISTRY.keys())
_valid_agent_keys = set(VALID_AGENTS)
if _registry_keys != _valid_agent_keys:
    raise RuntimeError(
        "AGENT_REGISTRY (core/agents) and VALID_AGENTS (core/orchestrator.py) are out of sync.\n"
        f"  In AGENT_REGISTRY only: {sorted(_registry_keys - _valid_agent_keys)}\n"
        f"  In VALID_AGENTS only:   {sorted(_valid_agent_keys - _registry_keys)}"
    )


HITL_NODES = ["coder", "data_analyst"]


def _as_execution_error(exc: Exception, node_name: str) -> AgentExecutionError:
    """Normalize node failures and preserve the node that actually failed."""
    if isinstance(exc, AgentExecutionError):
        exc.node_name = exc.node_name or node_name
        return exc
    return AgentExecutionError(str(exc), node_name=node_name)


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

        # The UI already sends the selected files, including any generated
        # files the user left checked. Only legacy clients need auto-attachment.
        if not state.get("explicit_context") and previous_artifact and previous_artifact.strip() not in file_context:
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
            "agent_meta": [RESET],
        }

    started_at = time.perf_counter()
    token = events.bind("orchestrator")
    try:
        enabled_agents = await load_enabled_agent_ids()
        agent_tools = await load_all_agent_tools()
        result, execution_queue, agent_tasks, reasoning = await run_orchestrator(
            state["user_prompt"],
            state.get("file_context", ""),
            agent_tools or None,
            enabled_agents,
        )
    except Exception as exc:
        await record_agent_result(
            agent_name="orchestrator", workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"), success=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
            error=str(exc), metadata={"mode": state.get("mode", "normal")},
        )
        raise _as_execution_error(exc, "orchestrator") from exc
    finally:
        events.unbind(token)

    await record_agent_result(
        agent_name="orchestrator", workspace_id=state.get("workspace_id"),
        thread_id=state.get("workspace_id"), success=True,
        latency_ms=result.latency_ms, tokens=result.tokens,
        model=result.model,
        metadata={"mode": state.get("mode", "normal"), "queue": execution_queue},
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
        "agent_meta": [RESET],
        "orchestrator_model": result.model,
    }


def router_node(state: WorkspaceState):
    """Pop the next sequential step or parallel batch from the queue."""
    queue = list(state.get("execution_queue", []))

    if not queue:
        return {
            "next_agent": "merger",
            "execution_queue": queue,
            "denied": [],
            "event_logs": ["Router: queue empty, routing to merger."],
        }

    next_step = queue.pop(0)

    log_msg = (
        f"Router: spinning up parallel batch {next_step}. "
        f"{len(queue)} step(s) remaining."
        if isinstance(next_step, list)
        else f"Router: popped '{next_step}'. {len(queue)} step(s) remaining."
    )

    return {
        "next_agent": next_step,
        "execution_queue": queue,
        "denied": [],
        "event_logs": [log_msg],
    }


def _make_specialist_node(agent_name: str, run_fn):
    """Wrap a registered specialist and normalize failures."""

    async def _node(state: WorkspaceState):
        # Denied before it started: the step goes on without it.
        if agent_name in (state.get("denied") or []):
            return {
                "specialist_output": [SKIPPED_BY_REVIEWER],
                "specialist_name": [agent_name],
                "event_logs": [f"Specialist '{agent_name}' was skipped: denied by reviewer."],
            }
        config_token = None
        model_name = None
        temperature = None
        started_at = time.perf_counter()
        event_token = events.bind(agent_name)
        # A node re-runs from the top after an approval pause: clear any text
        # the UI kept from the first attempt.
        events.emit({"kind": "reset", "reason": "start"})
        try:
            config = await load_agent_config(agent_name) or {}
            defaults = AGENT_DEFAULTS.get(agent_name, {})

            # Always enforce the right boundary, even when the registry row is
            # missing or still holds an older boundary text.
            base_prompt = config.get("system_prompt") or defaults.get("system_prompt", "")
            config = {**config, "system_prompt": apply_boundary(agent_name, base_prompt)}
            model_name = config.get("model") or defaults.get("model")
            temperature = config.get("temperature", defaults.get("temperature"))
            config_token = set_agent_config(config)

            # Each parallel branch receives its own state copy via Send.
            delegated_task = (state.get("agent_tasks") or {}).get(agent_name)
            specialist_state = dict(state)
            specialist_state["user_prompt"] = delegated_task or state.get("user_prompt", "")
            result = await run_fn(specialist_state)
        except GraphBubbleUp:
            # A human-approval pause (interrupt) is not a failure: let LangGraph handle it.
            raise
        except Exception as exc:
            await record_agent_result(
                agent_name=agent_name, workspace_id=state.get("workspace_id"),
                thread_id=state.get("workspace_id"), success=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
                error=str(exc), model=model_name,
            )
            raise _as_execution_error(exc, agent_name) from exc
        finally:
            if config_token is not None:
                reset_agent_config(config_token)
            events.unbind(event_token)

        logs = [f"Specialist '{agent_name}' completed its task."]
        if result.truncated:
            logs.append(f"Warning: '{agent_name}' output looked truncated (hit max_tokens).")

        await record_agent_result(
            agent_name=agent_name, workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"), success=True,
            latency_ms=result.latency_ms, tokens=result.tokens,
            model=result.model or model_name,
            metadata={
                "truncated": result.truncated,
                "temperature": temperature,
                "tool_calls": result.tool_calls,
                "configured_model": model_name,
                "sources": len(result.sources or []),
            },
        )

        return {
            "specialist_output": [result.artifact],
            "specialist_name": [agent_name],
            "total_tokens": result.tokens,
            "total_latency": result.latency_ms,
            "event_logs": logs,
            "tool_calls": result.tool_calls,
            "agent_meta": [{"agent": agent_name, "model": result.model,
                            "sources": result.sources or [], "latency_ms": result.latency_ms,
                            "tokens": result.tokens}],
        }

    return _node


async def merger_node(state: WorkspaceState):
    """Run the final deterministic merger after the execution queue has drained."""
    started_at = time.perf_counter()
    try:
        result = await run_merger(state)
    except Exception as exc:
        await record_agent_result(
            agent_name="merger", workspace_id=state.get("workspace_id"),
            thread_id=state.get("workspace_id"), success=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
            error=str(exc),
        )
        raise _as_execution_error(exc, "merger") from exc

    await record_agent_result(
        agent_name="merger", workspace_id=state.get("workspace_id"),
        thread_id=state.get("workspace_id"), success=True,
        latency_ms=result.latency_ms, tokens=result.tokens,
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

    return next_step


workflow = StateGraph(WorkspaceState)

workflow.add_node("orchestrator", orchestrator_node)
workflow.add_node("router", router_node)
workflow.add_node("merger", merger_node)

for _name, _fn in AGENT_REGISTRY.items():
    workflow.add_node(_name, _make_specialist_node(_name, _fn))

workflow.add_edge(START, "orchestrator")
workflow.add_edge("orchestrator", "router")

workflow.add_conditional_edges(
    "router",
    route_from_router,
    {
        **{name: name for name in AGENT_REGISTRY},
        "merger": "merger",
    },
)

# Every branch of a parallel batch finishes in the same superstep, so the router
# runs exactly once after ALL of them are done (natural barrier).
for _name in AGENT_REGISTRY:
    workflow.add_edge(_name, "router")

workflow.add_edge("merger", END)


def compile_graph(
    checkpointer: Optional[BaseCheckpointSaver] = None,
    interrupt_before: Optional[List[str]] = None,
) -> CompiledStateGraph:
    """Compile the workflow with optional LangGraph HITL interrupts.

    By default coder and data_analyst pause before execution. Pass [] when
    running a local test that should execute without human approval.
    """
    return workflow.compile(
        checkpointer=checkpointer,
        interrupt_before=(
            interrupt_before
            if interrupt_before is not None
            else HITL_NODES
        ),
    )