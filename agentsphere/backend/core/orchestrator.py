import json
import re
import time
from typing import Dict, List, Optional, Tuple, Union

from core import events
from core.common import AgentResult, AgentExecutionError, require_llm
from core.llm import ChatRequest, LLMError, chat, orchestrator_model

# Planning decides the whole run, so it uses the strong Groq model (a short
# JSON answer: well under a second on Groq). ORCHESTRATOR_MODEL overrides it;
# with both keys set it falls over to Gemini automatically.
MODEL_ID = str(orchestrator_model())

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
MAX_QUEUE_STEPS = 12

# Agents that consume other agents' output: always forced AFTER the agents
# they review/organize, never inside the same parallel batch.
_LATE_AGENTS = ["qa_reviewer", "file_manager"]
# Retrieves history for the others: always forced BEFORE them.
_EARLY_AGENT = "memory_archivist"
_CODE_AGENTS = {"coder", "designer_architect"}

AGENT_CAPABILITIES = {
    "web_researcher": "runs live Google-grounded web searches in parallel and writes a cited research brief. Use it for anything current, factual or comparative. Output: research brief with numbered sources (prose).",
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
    "AVAILABLE SPECIALISTS:\n"
    + _capabilities_block()
    + "\n\n"
    "EXECUTION RULES:\n"
    "1. Parallel Execution (PREFERRED): agents that do not need each other's output MUST be "
    "grouped together in one sub-list so they run simultaneously, e.g. "
    "[\"web_researcher\", \"designer_architect\", \"coder\"]. Only separate agents into "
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
    "- Single step: [\"coder\"]\n"
    "- Strict sequential: [\"strategist\", \"coder\", \"qa_reviewer\"]\n"
    "- Parallel batch followed by sequential: [[\"web_researcher\", \"data_analyst\"], \"strategist\"]\n"
    "- Parallel producers then review: [[\"designer_architect\", \"coder\"], \"qa_reviewer\", \"file_manager\"]\n\n"
    "INVALID (do not do this): [\"communications\", \"communications\", \"communications\"]\n\n"
    "Respond with ONLY a single JSON object — no markdown code fences, no prose before or after it. "
    "The object must have exactly this shape:\n"
    '{"execution_queue": [ ... ], "agent_tasks": {"agent_key": "isolated task instructions"}, '
    '"reasoning": "<one short sentence explaining the routing logic>"}'
)


def build_modifier_queue(
    rerun_target: str,
    user_prompt: str = "",
    allowed_agents: Optional[List[str]] = None,
) -> Tuple[List[str], Dict[str, str], str]:
    """Modifier mode: single-agent queue straight from the user's chosen
    rerun_target, with NO planning LLM call. The user's actual change request
    is embedded in the task so the specialist knows what to do."""
    if rerun_target == _EARLY_AGENT:
        raise ValueError(f"'{_EARLY_AGENT}' cannot be re-run in modifier mode.")
    target = rerun_target if rerun_target in VALID_AGENTS else DEFAULT_AGENT
    if allowed_agents is not None and target not in allowed_agents:
        raise ValueError(f"Modifier target '{target}' is not enabled.")

    if target in _CODE_AGENTS:
        task = (
            f"Perform the requested work as the {target} specialist only. "
            "Existing files are provided in the shared context: edit them, reuse their exact "
            "filenames (`### path/filename.ext` followed by a fenced code block), and return "
            "the complete updated content. Return only your deliverable."
        )
    else:
        task = (
            f"Perform the requested work as the {target} specialist only. "
            "Existing content is provided in the shared context: revise it directly in plain "
            "markdown to satisfy the change request (do not add file headings or fenced code "
            "blocks). Return only your deliverable."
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


def _parse_routing_json(raw: str) -> dict:
    """Best-effort extraction of the JSON object from the model's response."""
    text = (raw or "").strip()

    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?[ \t]*\r?\n?", "", text, count=1, flags=re.IGNORECASE)
        text = re.sub(r"\r?\n?```$", "", text).strip()

    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        pos = text.find("{")
        while pos != -1:
            try:
                parsed, _ = decoder.raw_decode(text, pos)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass
            pos = text.find("{", pos + 1)
    return {}


def _step_key(step: Union[str, List[str]]) -> frozenset:
    return frozenset(step) if isinstance(step, list) else frozenset((step,))


def _dedupe_consecutive_steps(
    queue: List[Union[str, List[str]]]
) -> Tuple[List[Union[str, List[str]]], List]:
    """Collapses consecutive identical top-level steps (comparing batches as sets)."""
    deduped: List[Union[str, List[str]]] = []
    dropped: List[Union[str, List[str]]] = []

    for step in queue:
        if deduped and _step_key(deduped[-1]) == _step_key(step):
            dropped.append(step)
            continue
        deduped.append(step)

    return deduped, dropped


def _enforce_dependencies(
    queue: List[Union[str, List[str]]]
) -> Tuple[List[Union[str, List[str]]], bool]:
    """Enforce global stage ordering: memory_archivist runs first and alone,
    producer steps run next (deduplicating non-consecutive repeats), and
    qa_reviewer / file_manager run after all producers."""
    early_present = False
    late_seen: List[str] = []
    core_steps: List[Union[str, List[str]]] = []
    seen_agents: set[str] = set()

    for step in queue:
        items = step if isinstance(step, list) else [step]
        core_batch: List[str] = []
        for agent in items:
            if agent == _EARLY_AGENT:
                early_present = True
            elif agent in _LATE_AGENTS:
                if agent not in late_seen:
                    late_seen.append(agent)
            elif agent not in seen_agents:
                seen_agents.add(agent)
                core_batch.append(agent)
        if core_batch:
            core_steps.append(core_batch if len(core_batch) > 1 else core_batch[0])

    result: List[Union[str, List[str]]] = []
    if early_present:
        result.append(_EARLY_AGENT)
    result.extend(core_steps)
    for agent in _LATE_AGENTS:
        if agent in late_seen:
            result.append(agent)
    return result, result != queue


def _validate_queue(
    raw_queue, reasoning: str, allowed: Optional[List[str]] = None
) -> Tuple[List[Union[str, List[str]]], str]:
    """Filters execution_queue down to valid, enabled agent keys, preserving
    order and sub-lists, then enforces dependency ordering."""
    if allowed is None:
        permitted = list(VALID_AGENTS)
    else:
        permitted = [a for a in VALID_AGENTS if a in allowed]
    if not permitted:
        return [], f"No agents are enabled; cannot plan a run. {reasoning}".strip()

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
            f"No valid agents in execution_queue ({raw_queue!r}); "
            f"defaulted to ['{fallback}']. {reasoning}"
        ).strip()

    valid_queue, repeat_drops = _dedupe_consecutive_steps(valid_queue)
    dropped.extend(repeat_drops)

    valid_queue, reordered = _enforce_dependencies(valid_queue)
    if reordered:
        reasoning = f"Reordered so reviewers/memory run in the right stage. {reasoning}".strip()

    if len(valid_queue) > MAX_QUEUE_STEPS:
        dropped.extend(valid_queue[MAX_QUEUE_STEPS:])
        valid_queue = valid_queue[:MAX_QUEUE_STEPS]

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

    tasks: Dict[str, str] = {}
    for raw_agent, task in raw_tasks.items():
        if not isinstance(raw_agent, str) or not isinstance(task, str):
            continue
        agent = raw_agent.strip()
        cleaned = task.strip()
        if agent in queued_agents and cleaned and agent not in tasks:
            tasks[agent] = cleaned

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
        "specialist that has the matching tool; specialists not listed have no tools):\n"
        + "\n".join(lines)
    )


async def run_orchestrator(
    user_prompt: str,
    file_context: str,
    agent_tools: Optional[Dict[str, List[str]]] = None,
    allowed_agents: Optional[List[str]] = None,
) -> Tuple[AgentResult, List[Union[str, List[str]]], Dict[str, str], str]:
    require_llm()
    start = time.perf_counter()

    context = file_context or ""
    if len(context) > MAX_PLANNER_CONTEXT_CHARS:
        context = context[:MAX_PLANNER_CONTEXT_CHARS] + "\n...[truncated for planning]"

    user_content = f"User objective:\n{user_prompt}"
    if context:
        user_content += f"\n\nShared file context:\n{context}"
    user_content += _format_agent_tools(agent_tools)

    model_id = str(orchestrator_model())
    events.activity("Planning the run", phase="plan")
    try:
        completion = await chat(
            ChatRequest(
                messages=[
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": user_content},
                ],
                max_tokens=2000,
                temperature=0.0,  # deterministic routing
                json_mode=True,
            ),
            model_id,
            on_event=events.model_event,
        )
    except LLMError as exc:
        raise AgentExecutionError(str(exc)) from exc

    raw = completion.text or ""
    parsed = _parse_routing_json(raw)
    raw_queue = parsed.get("execution_queue", [])
    raw_tasks = parsed.get("agent_tasks", {})
    reasoning = parsed.get("reasoning", "")
    if not isinstance(reasoning, str):
        reasoning = ""

    execution_queue, reasoning = _validate_queue(raw_queue, reasoning, allowed_agents)
    agent_tasks = _validate_agent_tasks(raw_tasks, execution_queue, user_prompt)

    tokens = completion.usage.total_tokens or (
        len(SYSTEM_PROMPT.split()) + len(user_content.split()) + len(raw.split())
    )
    result = AgentResult(
        artifact=raw, tokens=tokens,
        latency_ms=int((time.perf_counter() - start) * 1000),
        truncated=completion.truncated, model=str(completion.model),
    )
    return result, execution_queue, agent_tasks, reasoning
