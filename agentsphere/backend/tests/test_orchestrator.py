import json

import pytest

from core import orchestrator
from core.common import AgentExecutionError
from tests.fakes import completion


def test_fenced_json_keeps_the_word_json_inside_values():
    raw = '```json\n{"execution_queue": ["coder"], "agent_tasks": {"coder": "write json parser"}, "reasoning": "json"}\n```'
    plan = orchestrator.parse_routing_plan(raw)
    assert plan.execution_queue == ["coder"]
    assert plan.agent_tasks == {"coder": "write json parser"}
    assert plan.reasoning == "json"


def test_json_embedded_in_prose_is_recovered():
    plan = orchestrator.parse_routing_plan('Sure! {"execution_queue": ["strategist"]} hope that helps')
    assert plan.execution_queue == ["strategist"]


@pytest.mark.parametrize("raw", ["", "not json", "[1, 2]", '{"execution_queue": "coder"}'])
def test_garbage_degrades_to_empty_plan(raw):
    plan = orchestrator.parse_routing_plan(raw)
    assert plan.execution_queue == []


def test_validate_queue_drops_unknown_agents_and_falls_back():
    queue, reasoning = orchestrator._validate_queue(["hacker", 3], "")
    assert queue == [orchestrator.DEFAULT_AGENT]
    assert "defaulted" in reasoning


def test_validate_queue_orders_reviewers_after_parallel_work():
    queue, _ = orchestrator._validate_queue([["coder", "qa_reviewer", "memory_archivist"]], "")
    assert queue == ["memory_archivist", "coder", "qa_reviewer"]


def test_validate_queue_respects_disabled_agents():
    queue, _ = orchestrator._validate_queue(["coder", "strategist"], "", allowed=["strategist"])
    assert queue == ["strategist"]


def test_every_queued_agent_gets_a_task():
    tasks = orchestrator._validate_agent_tasks({"coder": "  build it  "}, ["coder", ["strategist"]], "goal")
    assert tasks["coder"] == "build it"
    assert "goal" in tasks["strategist"]


def test_modifier_queue_falls_back_for_unknown_target():
    queue, tasks, reasoning = orchestrator.build_modifier_queue("nope", "change the colour")
    assert queue == [orchestrator.DEFAULT_AGENT]
    assert "change the colour" in tasks[orchestrator.DEFAULT_AGENT]
    assert "not a valid agent" in reasoning


async def test_run_orchestrator_uses_json_mode(fake_llm):
    fake_llm.plan = {"execution_queue": [["coder", "strategist"]], "agent_tasks": {}, "reasoning": "r"}
    result, queue, tasks, _ = await orchestrator.run_orchestrator("build a site", "")
    assert queue == [["coder", "strategist"]]
    assert set(tasks) == {"coder", "strategist"}
    assert fake_llm.calls[0]["response_format"] == {"type": "json_object"}
    assert result.tokens == 50 and not result.tokens_estimated


async def test_run_orchestrator_retries_without_json_mode(fake_llm):
    def planner(request, n):
        if "response_format" in request:
            return AgentExecutionError("response_format json_object is not supported")
        return completion(json.dumps({"execution_queue": ["coder"]}))

    fake_llm.script["orchestrator"] = planner
    _, queue, _, _ = await orchestrator.run_orchestrator("x", "")
    assert queue == ["coder"]
    assert len(fake_llm.calls) == 2


async def test_run_orchestrator_truncates_large_context(fake_llm):
    await orchestrator.run_orchestrator("x", "y" * (orchestrator.MAX_PLANNER_CONTEXT_CHARS + 500))
    user = fake_llm.calls[0]["messages"][1]["content"]
    assert "[truncated for planning]" in user
    assert len(user) < orchestrator.MAX_PLANNER_CONTEXT_CHARS + 2000


async def test_missing_key_fails_fast_with_real_client(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    with pytest.raises(AgentExecutionError, match="GROQ_API_KEY"):
        await orchestrator.run_orchestrator("x", "")
