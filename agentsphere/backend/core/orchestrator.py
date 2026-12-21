import json
import os
import re
import time
from typing import Any, Dict, List, Optional, Tuple, Union

from pydantic import BaseModel, Field, ValidationError

from core.common import (
    DEFAULT_FAST_MODEL,
    AgentExecutionError,
    AgentResult,
    complete,
    llm_ready,
)

# Planning is a short, structured call: the fast model is enough. Override
# with ORCHESTRATOR_MODEL (any Groq model id, optionally "groq:"-prefixed).
MODEL_ID = os.getenv("ORCHESTRATOR_MODEL") or DEFAULT_FAST_MODEL

# Must exactly match the node keys registered in core/agents/__init__.py's
# AGENT_REGISTRY. graph.py raises at import time if they diverge.
VALID_AGENTS = [
    "web_researcher",
    "coder",
    "data_analyst",
    "communications",
    "designer_architect",
    "file_manager",
    "strategist",
    "qa_reviewer",
    "memory_archivist",
]

DEFAULT_AGENT = "strategist"  # fallback if the model returns something unusable

MAX_PLANNER_CONTEXT_CHARS = 12000

# Agents that consume other agents' output: always forced AFTER the agents
# they review/organize, never inside the same parallel batch.
_LATE_AGENTS = ["qa_reviewer", "file_manager"]
# Retrieves history for the others: always forced BEFORE them.
_EARLY_AGENT = "memory_archivist"

AGENT_CAPABILITIES = {
    "web_researcher": "gathers facts, context and references (uses live search tools when assigned). Output: research brief (prose).",
    "coder": "writes complete code files: backend logic, scripts, configs. Output: code files only.",
    "data_analyst": "analyses data/metrics and produces findings and tables. Output: prose + tables.",
    "communications": "drafts emails, announcements, docs, README-style copy. Output: prose.",
    "designer_architect": "creates responsive UI files (HTML/CSS/JS) and architecture notes. Output: UI files + notes.",
    "file_manager": "plans file naming, structure, merging and splitting. DEPENDS on other agents' output, so it runs after them.",
    "strategist": "roadmaps, priorities, data models and API payloads in prose. Default fallback agent.",
    "qa_reviewer": "reviews code/outputs for bugs and gives fixes. DEPENDS on other agents' output, so it runs after them.",
    "memory_archivist": "retrieves relevant history from earlier runs in this workspace. Run it FIRST and alone, only when past context helps.",
}


def _capabilities_block() -> str:
    return "\n".join(f"- {name}: {AGENT_CAPABILITIES[name]}" for name in VALID_AGENTS)


SYSTEM_PROMPT = (
    "You are the Orchestrator (Supervisor) in AgentSphere, a multi-agent system.\n"
    "Read the user's objective and any shared file context, then plan the execution queue "
    "of specialist agents required to fully accomplish it.\n\n"
    "AVAILABLE SPECIALISTS:\n" + _capabilities_block() + "\n\n"
    "EXECUTION RULES:\n"
    "1. Parallel Execution (PREFERRED): agents that do not need each other's output MUST be "
    "grouped together in one sub-list so they run simultaneously, e.g. "
    '["web_researcher", "designer_architect", "coder"]. Only separate agents into '
    "sequential steps when one genuinely needs the other's output.\n"
    "2. Sequential Execution: if an agent depends on a previous agent's output, put it in a "
    "later step. Typical pipeline: parallel producers -> qa_reviewer -> file_manager. If the "
    "coder must follow data models or an API contract, run strategist first, then coder.\n"
    "3. qa_reviewer and file_manager must never share a batch with the agents they review "
    "or organize; memory_archivist (if used) runs first and alone.\n"
    "4. No Repeats: never list the same agent, or the same parallel batch, two or more times "
    "in a row. Each agent should appear AT MOST ONCE overall unless there is a clear, distinct "
    "reason to revisit it. If an output might need revision, route to 'qa_reviewer' — do not "
    "call the same specialist again to 'try again'.\n"
    "5. Task Isolation: for every agent key that appears in execution_queue, add one entry "
    "to agent_tasks. Each value must be a highly specific, granular instruction for that "
    "agent's single responsibility. Do not copy the full user objective into every task. "
    "A task for web_researcher must contain research instructions only; a task for coder "
    "must contain implementation instructions only. Do not assign coding to research, "
    "analysis, planning, communications, file management, QA, or memory agents.\n"
    "6. Tool Awareness: if the user message includes a 'Live tool access' section, it lists "
    "the specialists that can perform real actions (web search, reading or writing files, "
    "repositories, email). When the objective needs one of those real actions, route it to "
    "a specialist that has the matching tool, and phrase that agent's task so it uses the "
    "tool. Specialists not listed have no tools and can only reason over text.\n\n"
    f"Valid agent keys are EXACTLY: {', '.join(VALID_AGENTS)}.\n\n"
    "Examples of valid 'execution_queue' formats:\n"
    '- Single step: ["coder"]\n'
    '- Strict sequential: ["strategist", "coder", "qa_reviewer"]\n'
    '- Parallel batch followed by sequential: [["web_researcher", "data_analyst"], "strategist"]\n'
    '- Parallel producers then review: [["designer_architect", "coder"], "qa_reviewer", "file_manager"]\n\n'
    'INVALID (do not do this): ["communications", "communications", "communications"]\n\n'
    "Respond with ONLY a single JSON object — no markdown code fences, no prose before or after it. "
    "The object must have exactly this shape:\n"
    '{"execution_queue": [ ... ], "agent_tasks": {"agent_key": "isolated task instructions"}, '
    '"reasoning": "<one short sentence explaining the routing logic>"}'
)


def build_modifier_queue(rerun_target: str, user_prompt: str = "") -> Tuple[List[str], Dict[str, str], str]:
    """Modifier mode: single-agent queue straight from the user's chosen
    rerun_target, with NO planning LLM call. The user's actual change request
    is embedded in the task so the specialist knows what to do."""
    target = rerun_target if rerun_target in VALID_AGENTS else DEFAULT_AGENT

    task = (
        f"Perform the requested work as the {target} specialist only. "
        "Existing files are provided in the shared context: edit them, reuse their exact "
        "filenames, and return the complete updated content. Return only your deliverable."
    )
    if user_prompt:
        task += f"\n\nUser's requested change:\n{user_prompt}"

    if target == rerun_target:
        reasoning = f"Modifier mode: re-running '{target}' only."
    else:
        reasoning = (
            f"Modifier mode: rerun_target '{rerun_target}' is not a valid agent; "
            f"defaulted to ['{DEFAULT_AGENT}']."
        )
    return [target], {target: task}, reasoning


class RoutingPlan(BaseModel):
    """Shape the planner must return. Individual queue entries are checked
    (and invalid ones dropped with an explanation) by ``_validate_queue``."""

    execution_queue: List[Any] = Field(default_factory=list)
    agent_tasks: Dict[str, str] = Field(default_factory=dict)
    reasoning: str = ""


_FENCE_RE = re.compile(r"^\s*```[A-Za-z0-9_-]*\s*\n(?P<body>.*?)\n?\s*```\s*$", re.DOTALL)


def _parse_routing_json(raw: str) -> dict:
    """Best-effort extraction of the JSON object from the model's response."""
    text = (raw or "").strip()

    fenced = _FENCE_RE.match(text)
    if fenced:
        text = fenced.group("body").strip()

    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start != -1 and end != -1 and end > start:
            try:
                parsed = json.loads(text[start : end + 1])
                return parsed if isinstance(parsed, dict) else {}
            except json.JSONDecodeError:
                pass
    return {}


def parse_routing_plan(raw: str) -> RoutingPlan:
    """Parse the planner output into a RoutingPlan. Wrong types degrade to
    empty values, never to an exception: the queue validator then explains
    what was dropped and falls back to a safe default agent."""
    data = _parse_routing_json(raw)
    queue = data.get("execution_queue")
    tasks = data.get("agent_tasks")
    reasoning = data.get("reasoning")
    try:
        return RoutingPlan(
            execution_queue=queue if isinstance(queue, list) else [],
            agent_tasks={k: v for k, v in tasks.items() if isinstance(k, str) and isinstance(v, str)}
            if isinstance(tasks, dict)
            else {},
            reasoning=reasoning if isinstance(reasoning, str) else "",
        )
    except ValidationError:  # pragma: no cover - fields are pre-sanitised above
        return RoutingPlan()


def _dedupe_consecutive_steps(queue: List[Union[str, List[str]]]) -> Tuple[List[Union[str, List[str]]], List]:
    """Collapses consecutive identical top-level steps."""
    deduped: List[Union[str, List[str]]] = []
    dropped: List[Union[str, List[str]]] = []

    for step in queue:
        if deduped and deduped[-1] == step:
            dropped.append(step)
            continue
        deduped.append(step)

    return deduped, dropped


def _enforce_dependencies(queue: List[Union[str, List[str]]]) -> Tuple[List[Union[str, List[str]]], bool]:
    """Inside a parallel batch, pull memory_archivist out in front and
    qa_reviewer / file_manager out behind, so a reviewer never runs
    simultaneously with the work it is supposed to review."""
    result: List[Union[str, List[str]]] = []
    for step in queue:
        if not isinstance(step, list):
            result.append(step)
            continue
        early = [a for a in step if a == _EARLY_AGENT]
        late = [a for a in _LATE_AGENTS if a in step]
        core = [a for a in step if a != _EARLY_AGENT and a not in _LATE_AGENTS]
        if not early and not late:
            result.append(step)
            continue
        result.extend(early)
        if core:
            result.append(core if len(core) > 1 else core[0])
        result.extend(late)
    return result, result != queue


def _validate_queue(
    raw_queue, reasoning: str, allowed: Optional[List[str]] = None
) -> Tuple[List[Union[str, List[str]]], str]:
    """Filters execution_queue down to valid, enabled agent keys, preserving
    order and sub-lists, then enforces dependency ordering."""
    permitted = [a for a in VALID_AGENTS if allowed is None or a in allowed] or list(VALID_AGENTS)
    fallback = DEFAULT_AGENT if DEFAULT_AGENT in permitted else permitted[0]

    if not isinstance(raw_queue, list):
        return [fallback], (
            f"Model returned a non-list execution_queue ({raw_queue!r}); "
            f"defaulted to ['{fallback}']. {reasoning}"
        ).strip()

    valid_queue: List[Union[str, List[str]]] = []
    dropped: list = []

    for item in raw_queue:
        if isinstance(item, list):
            valid_batch = list(
                dict.fromkeys(sub for sub in item if isinstance(sub, str) and sub in permitted)
            )
            dropped.extend([sub for sub in item if not (isinstance(sub, str) and sub in permitted)])
            if valid_batch:
                valid_queue.append(valid_batch if len(valid_batch) > 1 else valid_batch[0])
        elif isinstance(item, str):
            if item in permitted:
                valid_queue.append(item)
            else:
                dropped.append(item)
        else:
            dropped.append(item)

    if not valid_queue:
        return [fallback], (
            f"No valid agents in execution_queue ({raw_queue!r}); defaulted to ['{fallback}']. {reasoning}"
        ).strip()

    valid_queue, reordered = _enforce_dependencies(valid_queue)
    if reordered:
        reasoning = f"Reordered so reviewers/memory run in the right stage. {reasoning}".strip()

    valid_queue, repeat_drops = _dedupe_consecutive_steps(valid_queue)
    dropped.extend(repeat_drops)

    if dropped:
        reasoning = f"Dropped invalid/repeated queue entries {dropped!r}. {reasoning}".strip()

    return valid_queue, reasoning


def _validate_agent_tasks(
    raw_tasks, queue: List[Union[str, List[str]]], user_prompt: str = ""
) -> Dict[str, str]:
    """Keep non-empty task strings for queued agents, and give every queued
    agent a task (falling back to the full objective) so none ever runs blind."""
    if not isinstance(raw_tasks, dict):
        raw_tasks = {}

    queued_agents = []
    for step in queue:
        for agent in step if isinstance(step, list) else [step]:
            if agent not in queued_agents:
                queued_agents.append(agent)

    tasks = {
        agent: task.strip()
        for agent, task in raw_tasks.items()
        if agent in queued_agents and isinstance(task, str) and task.strip()
    }
    for agent in queued_agents:
        if agent not in tasks:
            tasks[agent] = (
                f"Complete the {agent} specialist responsibility for this objective. "
                f"Return only that specialist's deliverable.\n\nObjective:\n{user_prompt}"
            )
    return tasks


def _format_agent_tools(agent_tools: Optional[Dict[str, List[str]]]) -> str:
    """Tell the router which specialists currently have live tools."""
    if not agent_tools:
        return ""
    lines = [
        f"- {agent}: {', '.join(tools)}"
        for agent, tools in sorted(agent_tools.items())
        if agent in VALID_AGENTS and tools
    ]
    if not lines:
        return ""
    return (
        "\n\nLive tool access (route tasks that need these real-world "
        "capabilities - searching, reading/writing files, repos, email - to the "
        "specialist that has the matching tool; specialists not listed have no tools):\n" + "\n".join(lines)
    )


def _is_response_format_rejected(exc: Exception) -> bool:
    text = (getattr(exc, "detail", None) or str(exc)).lower()
    return "response_format" in text or "json_object" in text or "json mode" in text


async def run_orchestrator(
    user_prompt: str,
    file_context: str,
    agent_tools: Optional[Dict[str, List[str]]] = None,
    allowed_agents: Optional[List[str]] = None,
) -> Tuple[AgentResult, List[Union[str, List[str]]], Dict[str, str], str]:
    llm_ready()
    start = time.perf_counter()

    context = file_context or ""
    if len(context) > MAX_PLANNER_CONTEXT_CHARS:
        context = context[:MAX_PLANNER_CONTEXT_CHARS] + "\n...[truncated for planning]"

    user_content = f"User objective:\n{user_prompt}"
    if context:
        user_content += f"\n\nShared file context:\n{context}"
    user_content += _format_agent_tools(agent_tools)

    request = dict(
        model=MODEL_ID,
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_content},
        ],
        max_tokens=4000,
        temperature=0.0,  # deterministic routing
        # JSON mode: the provider guarantees syntactically valid JSON; the
        # schema is still validated below.
        response_format={"type": "json_object"},
    )
    try:
        response = await complete(request)
    except AgentExecutionError as exc:
        if not _is_response_format_rejected(exc):
            raise
        request.pop("response_format")
        response = await complete(request)

    latency_ms = int((time.perf_counter() - start) * 1000)
    raw = response["content"]
    truncated = response["finish_reason"] == "length"

    plan = parse_routing_plan(raw)
    execution_queue, reasoning = _validate_queue(plan.execution_queue, plan.reasoning, allowed_agents)
    agent_tasks = _validate_agent_tasks(plan.agent_tasks, execution_queue, user_prompt)

    tokens = response["total_tokens"]
    estimated = not tokens
    if estimated:
        tokens = len(raw.split()) + len(user_content.split())

    result = AgentResult(
        artifact=raw,
        tokens=tokens,
        latency_ms=latency_ms,
        truncated=truncated,
        tokens_estimated=estimated,
    )
    return result, execution_queue, agent_tasks, reasoning
