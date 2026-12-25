from core.orchestrator import (
    DEFAULT_AGENT,
    VALID_AGENTS,
    _parse_routing_json,
    _validate_agent_tasks,
    _validate_queue,
    build_modifier_queue,
)
from core.agents import AGENT_REGISTRY


def test_registry_and_valid_agents_stay_in_sync():
    assert set(VALID_AGENTS) == set(AGENT_REGISTRY)


def test_parse_plain_fenced_and_wrapped_json():
    raw = '{"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}'
    assert _parse_routing_json(raw)["execution_queue"] == ["coder"]
    assert _parse_routing_json("```json\n" + raw + "\n```")["execution_queue"] == ["coder"]
    assert _parse_routing_json("Sure! Here you go:\n" + raw + "\nThanks")["reasoning"] == "r"
    assert _parse_routing_json("not json at all") == {}
    assert _parse_routing_json("[1, 2, 3]") == {}


def test_invalid_and_unknown_agents_are_dropped():
    queue, reasoning = _validate_queue(["coder", "hacker", 42], "")
    assert queue == ["coder"]
    assert "Dropped" in reasoning


def test_non_list_or_empty_queue_falls_back_to_default():
    assert _validate_queue("coder", "")[0] == [DEFAULT_AGENT]
    assert _validate_queue(["nobody"], "")[0] == [DEFAULT_AGENT]


def test_reviewers_and_memory_are_pulled_out_of_parallel_batches():
    queue, reasoning = _validate_queue(
        [["memory_archivist", "coder", "designer_architect", "qa_reviewer", "file_manager"]], ""
    )
    assert queue == [
        "memory_archivist",
        ["coder", "designer_architect"],
        "qa_reviewer",
        "file_manager",
    ]
    assert "Reordered" in reasoning


def test_consecutive_repeats_are_collapsed():
    queue, _ = _validate_queue(["communications", "communications", "communications"], "")
    assert queue == ["communications"]


def test_single_item_batch_is_flattened_and_duplicates_removed():
    queue, _ = _validate_queue([["coder", "coder"]], "")
    assert queue == ["coder"]


def test_disabled_agents_are_filtered_out():
    queue, _ = _validate_queue(["coder", "strategist"], "", allowed=["strategist"])
    assert queue == ["strategist"]


def test_every_queued_agent_gets_a_task():
    tasks = _validate_agent_tasks(
        {"coder": "  build it  ", "ghost": "x", "strategist": ""},
        [["coder", "strategist"]],
        "Make an app",
    )
    assert tasks["coder"] == "build it"
    assert "ghost" not in tasks
    assert "Make an app" in tasks["strategist"]


def test_modifier_queue_uses_target_or_falls_back():
    queue, tasks, reasoning = build_modifier_queue("coder", "rename the button")
    assert queue == ["coder"]
    assert "rename the button" in tasks["coder"]

    queue, tasks, reasoning = build_modifier_queue("not_an_agent")
    assert queue == [DEFAULT_AGENT]
    assert "not a valid agent" in reasoning


def test_orchestrator_plans_with_the_strong_default():
    import core.common as common
    import core.orchestrator as orchestrator

    assert orchestrator.MODEL_ID == common.DEFAULT_STRONG_MODEL
    assert common.resolve_model(orchestrator.MODEL_ID) == ("groq", "llama-3.3-70b-versatile")


def test_run_orchestrator_asks_for_json_and_validates_the_plan(fake_providers):
    import asyncio
    import json

    from core.orchestrator import run_orchestrator

    plan = {
        "execution_queue": [["web_researcher", "coder"], "ghost", "qa_reviewer"],
        "agent_tasks": {"web_researcher": "find facts", "coder": "build"},
        "reasoning": "research and build in parallel",
    }
    fake_providers["groq"].script = lambda model_id, req: json.dumps(plan)
    result, queue, tasks, reasoning = asyncio.run(run_orchestrator("Make a tracker", "", None, None))

    model_id, request = fake_providers["groq"].calls[0]
    assert model_id == "llama-3.3-70b-versatile"
    assert request.json_mode is True and request.temperature == 0.0
    assert queue == [["web_researcher", "coder"], "qa_reviewer"]
    assert tasks["coder"] == "build" and "Make a tracker" in tasks["qa_reviewer"]
    assert "Dropped" in reasoning
    assert result.model == "groq:llama-3.3-70b-versatile"
    assert result.tokens == 12


def test_run_orchestrator_garbage_reply_falls_back_to_default_agent(fake_providers):
    import asyncio

    from core.orchestrator import run_orchestrator

    fake_providers["groq"].script = lambda model_id, req: "I cannot plan this."
    _, queue, tasks, _ = asyncio.run(run_orchestrator("hi", "", None, None))
    assert queue == [DEFAULT_AGENT]
    assert set(tasks) == {DEFAULT_AGENT}


def test_run_orchestrator_failure_is_an_agent_error(fake_providers, monkeypatch):
    import asyncio

    import pytest

    from core.common import AgentExecutionError
    from core.llm import LLMError
    from core.orchestrator import run_orchestrator

    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    for provider in fake_providers.values():
        provider.script = lambda model_id, req: LLMError("bad key", kind="auth", status=401)
    with pytest.raises(AgentExecutionError, match="Every model failed"):
        asyncio.run(run_orchestrator("hi", "", None, None))


# --- Audit regression tests -----------------------------------------------------------

def test_parse_routing_json_preserves_json_word_and_uses_raw_decode():
    raw = '```JSON\n{"execution_queue": ["coder"], "reasoning": "build json parser"}\n```'
    parsed = _parse_routing_json(raw)
    assert parsed["execution_queue"] == ["coder"]
    assert parsed["reasoning"] == "build json parser"

    wrapped = 'Note {not json} then {"execution_queue": ["strategist"], "reasoning": "ok"} and {"extra": 1}'
    assert _parse_routing_json(wrapped)["execution_queue"] == ["strategist"]


def test_cross_step_stage_ordering_dedup_and_cap():
    queue, reasoning = _validate_queue(
        ["file_manager", "coder", "qa_reviewer", "designer_architect", "memory_archivist", "coder"],
        "",
    )
    assert queue == ["memory_archivist", "coder", "designer_architect", "qa_reviewer", "file_manager"]
    assert "Reordered" in reasoning

    # Parallel batches compared as frozensets
    q2, _ = _validate_queue([["coder", "designer_architect"], ["designer_architect", "coder"]], "")
    assert q2 == [["coder", "designer_architect"]]

    # Non-consecutive alternating cycle collapsed
    q3, _ = _validate_queue(["coder", "strategist", "coder", "strategist"], "")
    assert q3 == ["coder", "strategist"]


def test_empty_allowed_list_does_not_fall_back_to_all_agents():
    queue, reasoning = _validate_queue(["coder"], "", allowed=[])
    assert queue == []
    assert "No agents are enabled" in reasoning


def test_build_modifier_queue_checks_allowed_memory_and_tailors_prompt():
    import pytest

    with pytest.raises(ValueError, match="memory_archivist"):
        build_modifier_queue("memory_archivist", "redo")
    with pytest.raises(ValueError, match="not enabled"):
        build_modifier_queue("coder", "fix", allowed_agents=["strategist"])

    _, code_tasks, _ = build_modifier_queue("coder", "fix bug")
    assert "fenced code block" in code_tasks["coder"]
    _, prose_tasks, _ = build_modifier_queue("strategist", "tighten plan")
    assert "plain markdown" in prose_tasks["strategist"]
    assert "do not add file headings or fenced code" in prose_tasks["strategist"].lower()


def test_validate_agent_tasks_strips_keys():
    tasks = _validate_agent_tasks({"  coder  ": "  implement  "}, ["coder"], "obj")
    assert tasks == {"coder": "implement"}


def test_run_orchestrator_reads_model_dynamically_and_counts_system_prompt(fake_providers, monkeypatch):
    import asyncio
    from core.llm.types import ChatResult, ModelRef, Usage
    from core.orchestrator import SYSTEM_PROMPT, run_orchestrator

    monkeypatch.setenv("ORCHESTRATOR_MODEL", "gemini:gemini-2.5-flash")
    fake_providers["gemini"].script = lambda m, r: ChatResult(
        text='{"execution_queue": ["coder"], "agent_tasks": {"coder": "go"}}',
        model=ModelRef("gemini", m),
        usage=Usage(prompt_tokens=0, completion_tokens=0, total_tokens=0),
    )
    result, queue, _, _ = asyncio.run(run_orchestrator("build", "", None, None))
    assert result.model == "gemini:gemini-2.5-flash"
    assert queue == ["coder"]
    assert result.tokens >= len(SYSTEM_PROMPT.split())
