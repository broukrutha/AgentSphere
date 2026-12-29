from typing import TypedDict, Annotated, List, Union

# --- Custom reducers -------------------------------------------------------
#
# specialist_output / specialist_name / event_logs previously used plain
# `operator.add`, which means every value ever written to a checkpointed
# thread — i.e. every past prompt run against the same workspace_id — kept
# getting concatenated onto the list forever. The same problem applied to
# total_tokens / total_latency via `operator.add` on ints.
#
# These reducers add a "reset" escape hatch. orchestrator_node (the first
# node to run in every invocation) uses it to wipe out whatever was left
# over from a *previous* run in the same thread before router/specialists
# start writing to it again — while parallel specialist nodes within the
# *same* run still append/add normally to each other, since only the first
# element of an update list is ever checked for the sentinel.

RESET = "__RESET__"

# What a step you denied leaves behind instead of an output.
SKIPPED_PREFIX = "[Skipped"
SKIPPED_BY_REVIEWER = f"{SKIPPED_PREFIX} — denied by reviewer before execution]"


def is_skipped(output) -> bool:
    return str(output or "").startswith(SKIPPED_PREFIX)


def reset_or_append(existing: List, new: List) -> List:
    """List reducer. If `new` starts with the RESET sentinel, replace the
    existing list entirely (dropping the sentinel) instead of appending."""
    if new and new[0] == RESET:
        return list(new[1:])
    return (existing or []) + list(new)


def reset_or_sum(existing: int, new) -> int:
    """Int reducer. `new` is either a plain int (added, same behavior as
    operator.add before) or a ("__RESET__", value) tuple, which replaces the
    running total outright instead of adding to it."""
    if isinstance(new, tuple) and len(new) == 2 and new[0] == RESET:
        return new[1]
    return (existing or 0) + new


class WorkspaceState(TypedDict):
    user_prompt: str
    file_context: str
    explicit_context: bool
    workspace_id: str
    mode: str
    rerun_target: str
    execution_queue: List[Union[str, List[str]]]
    execution_plan: List[Union[str, List[str]]]
    agent_tasks: dict[str, str]
    tool_calls: Annotated[List[dict], reset_or_append]

    # Set by router_node. Can be a single agent string or a list of parallel agents.
    next_agent: Union[str, List[str]]

    # Agents of the current step the reviewer denied; the router clears it.
    denied: List[str]

    orchestrator_reasoning: str

    specialist_output: Annotated[List[str], reset_or_append]
    specialist_name: Annotated[List[str], reset_or_append]

    final_artifact: str
    base_artifact: str

    # Per-specialist run details: answering model, cited sources, timing.
    agent_meta: Annotated[List[dict], reset_or_append]
    orchestrator_model: str

    total_tokens: Annotated[int, reset_or_sum]
    total_latency: Annotated[int, reset_or_sum]
    event_logs: Annotated[List[str], reset_or_append]