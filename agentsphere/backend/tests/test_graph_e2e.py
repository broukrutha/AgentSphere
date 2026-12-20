"""Full graph runs with a scripted LLM and an in-memory checkpointer."""
import asyncio
import json

try:
    from langgraph.checkpoint.memory import InMemorySaver as MemorySaver
except ImportError:  # older LangGraph
    from langgraph.checkpoint.memory import MemorySaver

from core.graph import compile_graph
from main import _has_pending_approval

FENCE = "```"


def responder_for(queue, tasks=None):
    def respond(system, user):
        if "Orchestrator" in system:
            return json.dumps({
                "execution_queue": queue,
                "agent_tasks": tasks or {},
                "reasoning": "test plan",
            })
        if "Coder specialist" in system:
            return f"### app.py\n{FENCE}python\nprint('built')\n{FENCE}"
        if "QA / Reviewer" in system:
            # The reviewer must see the producers' output in its context.
            assert "print('built')" in user
            return "No bugs found."
        return "Research notes."

    return respond


def inputs(prompt="Build an app"):
    return {
        "workspace_id": "ws_test",
        "user_prompt": prompt,
        "file_context": "",
        "mode": "creator",
        "rerun_target": "",
        "agent_tasks": {},
    }


def test_parallel_batch_then_review_produces_merged_artifact(fake_llm):
    calls = fake_llm(responder_for([["web_researcher", "coder"], "qa_reviewer"]))
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    config = {"configurable": {"thread_id": "t1"}}

    final = asyncio.run(graph.ainvoke(inputs(), config))

    assert final["execution_plan"] == [["web_researcher", "coder"], "qa_reviewer"]
    assert sorted(final["specialist_name"][:2]) == ["coder", "web_researcher"]
    assert final["specialist_name"][2] == "qa_reviewer"
    artifact = final["final_artifact"]
    assert "### app.py" in artifact
    assert "### web_researcher.md" in artifact
    assert "### qa_reviewer.md" in artifact
    assert final["total_tokens"] == 10 * len(calls)

    # Strong-model agents (coder) and fast-model agents get different defaults.
    models = {system.split(" specialist")[0].split("the ")[-1]: model for model, system in calls}
    assert models["Coder"] == "openai/gpt-oss-120b"
    assert models["Web Researcher"] == "openai/gpt-oss-20b"


def test_second_run_in_same_thread_resets_previous_outputs(fake_llm):
    fake_llm(responder_for(["web_researcher"]))
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    config = {"configurable": {"thread_id": "t2"}}

    asyncio.run(graph.ainvoke(inputs("first"), config))
    second = asyncio.run(graph.ainvoke(inputs("second"), config))

    assert second["specialist_name"] == ["web_researcher"]
    assert second["total_tokens"] == 20  # orchestrator + one specialist, not cumulative


def test_hitl_pauses_before_coder_and_resumes_on_approve(fake_llm):
    fake_llm(responder_for(["strategist", "coder"]))
    graph = compile_graph(checkpointer=MemorySaver())  # default HITL nodes
    config = {"configurable": {"thread_id": "t3"}}

    async def scenario():
        await graph.ainvoke(inputs(), config)
        paused = await graph.aget_state(config)
        assert paused.next == ("coder",)
        assert _has_pending_approval(paused)

        final = await graph.ainvoke(None, config)  # approve = resume as-is
        return final

    final = asyncio.run(scenario())
    assert "### app.py" in final["final_artifact"]


def test_hitl_deny_skips_the_agent(fake_llm):
    fake_llm(responder_for(["strategist", "coder"]))
    graph = compile_graph(checkpointer=MemorySaver())
    config = {"configurable": {"thread_id": "t4"}}

    async def scenario():
        await graph.ainvoke(inputs(), config)
        # Same update main.py applies when the reviewer clicks "Deny".
        await graph.aupdate_state(
            config,
            {"specialist_output": ["[Skipped — denied by reviewer before execution]"],
             "specialist_name": ["coder"]},
            as_node="coder",
        )
        return await graph.ainvoke(None, config)

    final = asyncio.run(scenario())
    assert "### app.py" not in final["final_artifact"]
    assert "### strategist.md" in final["final_artifact"]
