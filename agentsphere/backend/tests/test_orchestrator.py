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
    with pytest.raises(AgentExecutionError, match="No model accepted its API key"):
        asyncio.run(run_orchestrator("hi", "", None, None))
