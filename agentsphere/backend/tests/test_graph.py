"""End-to-end graph tests on an in-memory checkpointer with a scripted LLM.

They cover the behaviours that broke in the old static-interrupt design:
per-branch approval in a parallel batch, denial that keeps siblings,
durable replay (no repeated LLM calls on resume) and tool approvals bound
to the exact call.
"""

import pytest
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphRecursionError
from langgraph.types import Command, RetryPolicy

from core import config
from core import graph as graph_module
from core.common import AgentExecutionError
from core.mcp_client import McpTool, get_mcp
from core.run_events import build_resume, pending_approvals, rehydrate_payload, run_config
from tests.fakes import completion

PARALLEL_PLAN = {"execution_queue": [["coder", "strategist"]], "agent_tasks": {}, "reasoning": "test"}


def _inputs(prompt="build it", workspace_id="ws_test"):
    return {
        "user_prompt": prompt,
        "file_context": "",
        "mode": "creator",
        "rerun_target": "",
        "agent_tasks": {},
        "workspace_id": workspace_id,
    }


def _cfg(thread="ws_test"):
    return {"configurable": {"thread_id": thread}, "recursion_limit": 100}


def _compile(hitl_nodes=()):
    return graph_module.compile_graph(InMemorySaver(), hitl_nodes=list(hitl_nodes))


async def test_full_parallel_run_without_approvals(fake_llm):
    fake_llm.plan = PARALLEL_PLAN
    app = _compile()
    final = await app.ainvoke(_inputs(), _cfg())

    assert "### coder/main.py" in final["final_artifact"]
    assert "### strategist.md" in final["final_artifact"]
    assert sorted(final["specialist_name"]) == ["coder", "strategist"]
    # Orchestrator (50) + two specialists (20 each); the merger adds nothing.
    assert final["total_tokens"] == 90
    assert fake_llm.calls_by_agent == {"orchestrator": 1, "coder": 1, "strategist": 1}


async def test_unknown_hitl_node_is_rejected():
    with pytest.raises(ValueError, match="unknown agents"):
        graph_module.build_workflow(["not_an_agent"])


async def test_approval_pauses_only_the_reviewed_branch(fake_llm):
    fake_llm.plan = PARALLEL_PLAN
    app = _compile(hitl_nodes=["coder"])
    await app.ainvoke(_inputs(), _cfg())

    snapshot = await app.aget_state(_cfg())
    approvals = pending_approvals(snapshot)
    assert [(a["node"], a["kind"]) for a in approvals] == [("coder", "node")]
    # The sibling already ran; the reviewed node has not called the model.
    assert fake_llm.calls_by_agent == {"orchestrator": 1, "strategist": 1}

    payload = rehydrate_payload(snapshot)
    assert payload["pending_approvals"][0]["node"] == "coder"
    assert any(n["id"] == "coder" and n["status"] == "pending" for n in payload["timeline"])

    command, selected = build_resume(approvals, approved=True)
    assert len(selected) == 1
    final = await app.ainvoke(command, _cfg())

    assert "### coder/main.py" in final["final_artifact"]
    assert "### strategist.md" in final["final_artifact"]
    # Strategist was replayed from the checkpoint, not called again.
    assert fake_llm.calls_by_agent == {"orchestrator": 1, "strategist": 1, "coder": 1}
    assert pending_approvals(await app.aget_state(_cfg())) == []


async def test_denial_skips_only_that_node_and_keeps_siblings(fake_llm):
    fake_llm.plan = PARALLEL_PLAN
    app = _compile(hitl_nodes=["coder"])
    await app.ainvoke(_inputs(), _cfg())
    approvals = pending_approvals(await app.aget_state(_cfg()))

    command, _ = build_resume(approvals, approved=False)
    final = await app.ainvoke(command, _cfg())

    assert graph_module.SKIPPED_BY_REVIEWER in final["specialist_output"]
    assert "### strategist.md" in final["final_artifact"]
    assert "coder/main.py" not in final["final_artifact"]
    assert "coder" not in fake_llm.calls_by_agent


async def test_each_parallel_approval_is_answered_independently(fake_llm):
    fake_llm.plan = {"execution_queue": [["coder", "data_analyst"]], "agent_tasks": {}, "reasoning": "r"}
    app = _compile(hitl_nodes=["coder", "data_analyst"])
    await app.ainvoke(_inputs(), _cfg())
    approvals = pending_approvals(await app.aget_state(_cfg()))
    assert sorted(a["node"] for a in approvals) == ["coder", "data_analyst"]

    coder = next(a for a in approvals if a["node"] == "coder")
    command, selected = build_resume(approvals, approved=True, interrupt_id=coder["interrupt_id"])
    assert [a["node"] for a in selected] == ["coder"]
    await app.ainvoke(command, _cfg())

    remaining = pending_approvals(await app.aget_state(_cfg()))
    assert [a["node"] for a in remaining] == ["data_analyst"]

    command, _ = build_resume(remaining, approved=False)
    final = await app.ainvoke(command, _cfg())
    assert "### coder/main.py" in final["final_artifact"]
    assert "data_analyst" not in fake_llm.calls_by_agent


async def test_unknown_interrupt_id_resumes_nothing():
    command, selected = build_resume([{"interrupt_id": "a", "node": "coder"}], True, interrupt_id="zzz")
    assert command is None and selected == []


def _install_write_tool(monkeypatch, calls):
    mcp = get_mcp()
    mcp._tools["files__write"] = McpTool(
        qualified_name="files__write",
        server="files",
        name="write",
        description="Write a file",
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        read_only=False,
    )

    async def fake_call(name, args):
        calls.append((name, args))
        return "written"

    monkeypatch.setattr(mcp, "call", fake_call)

    async def fake_config(agent_id):
        return {"tools": ["files__write"]} if agent_id == "coder" else None

    monkeypatch.setattr(graph_module, "load_agent_config", fake_config)


def _tool_then_answer(request, n):
    if n == 0:
        return completion(tool_calls=[("call_1", "files__write", {"path": "out.txt"})], tokens=7)
    return completion("### main.py\n```python\nprint('done')\n```", tokens=9)


async def test_write_tool_waits_for_approval_bound_to_the_call(fake_llm, monkeypatch):
    tool_calls = []
    _install_write_tool(monkeypatch, tool_calls)
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = _tool_then_answer
    app = _compile()

    await app.ainvoke(_inputs(), _cfg())
    approvals = pending_approvals(await app.aget_state(_cfg()))
    assert len(approvals) == 1
    approval = approvals[0]
    assert approval["kind"] == "tool"
    assert approval["tool"] == "files__write"
    assert approval["arguments"] == {"path": "out.txt"}
    assert approval["fingerprint"]
    assert tool_calls == []

    # A decision for some other call is ignored and the reviewer is asked again.
    forged = Command(resume={approval["interrupt_id"]: {"approved": True, "fingerprint": "f" * 32}})
    await app.ainvoke(forged, _cfg())
    still = pending_approvals(await app.aget_state(_cfg()))
    assert len(still) == 1 and still[0]["fingerprint"] == approval["fingerprint"]
    assert tool_calls == []

    command, _ = build_resume(still, approved=True)
    final = await app.ainvoke(command, _cfg())
    assert tool_calls == [("files__write", {"path": "out.txt"})]
    assert "### main.py" in final["final_artifact"]
    # The first model turn was replayed from the checkpoint on every resume.
    assert fake_llm.calls_by_agent["coder"] == 2
    assert final["tool_calls"][0]["status"] == "ok"


async def test_denied_tool_is_not_executed(fake_llm, monkeypatch):
    tool_calls = []
    _install_write_tool(monkeypatch, tool_calls)
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = _tool_then_answer
    app = _compile()

    await app.ainvoke(_inputs(), _cfg())
    command, _ = build_resume(pending_approvals(await app.aget_state(_cfg())), approved=False)
    final = await app.ainvoke(command, _cfg())

    assert tool_calls == []
    assert final["tool_calls"][0]["status"] == "denied"
    # The model saw the denial and still produced an answer.
    assert "### main.py" in final["final_artifact"]


async def test_tools_not_assigned_to_the_agent_are_refused(fake_llm, monkeypatch):
    tool_calls = []
    _install_write_tool(monkeypatch, tool_calls)

    async def no_tools(agent_id):
        return None

    monkeypatch.setattr(graph_module, "load_agent_config", no_tools)
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = _tool_then_answer
    final = await _compile().ainvoke(_inputs(), _cfg())
    assert tool_calls == []
    # With no tools assigned, no tool specs are sent, so the model's call is ignored.
    assert "tools" not in fake_llm.calls[1]
    assert final["final_artifact"]


async def test_permanent_errors_fail_the_run_with_the_node_name(fake_llm):
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}
    fake_llm.script["coder"] = lambda request, n: AgentExecutionError("model refused")
    with pytest.raises(AgentExecutionError) as err:
        await _compile().ainvoke(_inputs(), _cfg())
    assert err.value.node_name == "coder"
    assert fake_llm.calls_by_agent["coder"] == 1  # not retried


async def test_transient_errors_are_retried_once(fake_llm, monkeypatch):
    monkeypatch.setattr(
        graph_module,
        "NODE_RETRY_POLICY",
        RetryPolicy(max_attempts=2, initial_interval=0.01, retry_on=lambda e: getattr(e, "transient", False)),
    )
    fake_llm.plan = {"execution_queue": ["coder"], "agent_tasks": {}, "reasoning": "r"}

    def flaky(request, n):
        if n == 0:
            return AgentExecutionError("rate limited", transient=True)
        return completion("### main.py\n```python\nok = True\n```")

    fake_llm.script["coder"] = flaky
    final = await _compile().ainvoke(_inputs(), _cfg())
    assert "ok = True" in final["final_artifact"]
    assert fake_llm.calls_by_agent["coder"] == 2


async def test_long_plans_fit_the_default_recursion_limit(fake_llm):
    agents = ["strategist", "coder", "communications", "designer_architect", "data_analyst"]
    queue = agents + agents  # 10 sequential steps; the old fixed limit of 20 failed above 8
    fake_llm.plan = {"execution_queue": queue, "agent_tasks": {}, "reasoning": "r"}
    cfg = run_config("ws_test", config.graph_recursion_limit())
    final = await _compile().ainvoke(_inputs(), cfg)
    assert len(final["specialist_name"]) == 10

    fake_llm.calls_by_agent.clear()
    with pytest.raises(GraphRecursionError):
        await _compile().ainvoke(_inputs(), {**_cfg("other"), "recursion_limit": 20})


async def test_modifier_mode_skips_the_planner(fake_llm):
    app = _compile()
    await app.ainvoke(_inputs(), _cfg())
    fake_llm.calls_by_agent.clear()
    final = await app.ainvoke(
        {**_inputs("make it blue"), "mode": "modifier", "rerun_target": "coder"}, _cfg()
    )
    assert fake_llm.calls_by_agent == {"coder": 1}
    assert final["execution_plan"] == ["coder"]
