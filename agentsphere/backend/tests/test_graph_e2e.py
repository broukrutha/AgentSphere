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
    assert final["total_tokens"] == 12 * len(calls)   # every model call is counted once

    # Each call goes to the model its role calls for.
    def model_for(marker):
        return {model for model, system in calls if marker in system}

    assert model_for("Coder specialist") == {"gemini-flash-latest"}
    assert model_for("QA / Reviewer") == {"llama-3.3-70b-versatile"}
    assert model_for("Orchestrator") == {"llama-3.3-70b-versatile"}
    assert model_for("You plan web research") == {"llama-3.1-8b-instant"}        # fast planner
    assert model_for("Answer the question using Google Search") == {"gemini-flash-latest"}
    assert not any("gpt" in model or "openai" in model for model, _ in calls)


def test_second_run_in_same_thread_resets_previous_outputs(fake_llm):
    fake_llm(responder_for(["web_researcher"]))
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    config = {"configurable": {"thread_id": "t2"}}

    first = asyncio.run(graph.ainvoke(inputs("first"), config))
    second = asyncio.run(graph.ainvoke(inputs("second"), config))

    assert second["specialist_name"] == ["web_researcher"]
    assert second["total_tokens"] == first["total_tokens"] > 0   # per run, not cumulative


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


def test_tool_approval_replay_never_reruns_llm_or_earlier_tools(monkeypatch, fake_providers):
    """Real LangGraph MemorySaver test for C1: read-only tool -> write #1 -> write #2 -> final answer.
    LLM round 0, read tool, write #1, and write #2 must each execute at most ONCE."""
    from types import SimpleNamespace
    from langgraph.types import Command
    import core.common as common
    from core.llm.types import ChatResult, ModelRef, ToolCall, Usage

    mcp_calls = []

    class RecordingMcp:
        def __init__(self):
            self.tools = {
                "fs__read": SimpleNamespace(read_only=True, server="fs"),
                "fs__write": SimpleNamespace(read_only=False, server="fs"),
            }

        def server_version(self, _server):
            return 1

        def get(self, name):
            return self.tools.get(name)

        def tool_specs(self, names):
            return [
                {"type": "function", "function": {"name": n, "parameters": {}}}
                for n in names if n in self.tools
            ]

        async def call_result(self, name, args):
            mcp_calls.append((name, args))
            return f"ok:{name}:{args.get('path')}", False

    mcp = RecordingMcp()
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)

    llm_calls = []

    def groq_script(model_id, req):
        llm_calls.append(("groq", len(req.messages)))
        if any("Orchestrator" in (m.get("content") or "") for m in req.messages if m.get("role") == "system"):
            return json.dumps({"execution_queue": ["strategist"], "agent_tasks": {}, "reasoning": "plan"})
        # Strategist rounds:
        tool_msgs = [m for m in req.messages if m.get("role") == "tool"]
        if not tool_msgs:
            return ChatResult(
                text="thinking",
                model=ModelRef("groq", model_id),
                usage=Usage(total_tokens=10),
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCall(id="c0", name="fs__read", arguments={"path": "in.txt"}),
                    ToolCall(id="c1", name="fs__write", arguments={"path": "out1.txt"}),
                ],
            )
        if len(tool_msgs) == 2:
            return ChatResult(
                text="more",
                model=ModelRef("groq", model_id),
                usage=Usage(total_tokens=10),
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c2", name="fs__write", arguments={"path": "out2.txt"})],
            )
        return ChatResult(text="Done writing both.", model=ModelRef("groq", model_id), usage=Usage(total_tokens=10))

    fake_providers["groq"].script = groq_script

    import core.graph as graph_mod

    orig_loader = graph_mod.load_agent_state

    async def fake_state(agent_id):
        if agent_id == "strategist":
            return {"tools": ["fs__read", "fs__write"]}, False
        return await orig_loader(agent_id)

    monkeypatch.setattr(graph_mod, "load_agent_state", fake_state)
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    cfg = {"configurable": {"thread_id": "t_replay"}}

    async def scenario():
        p1 = await graph.ainvoke(inputs("write files"), cfg)
        intr1 = p1["__interrupt__"][0].value
        assert intr1["tool"] == "fs__write" and intr1["arguments"] == {"path": "out1.txt"}
        assert len(intr1["fingerprint"]) == 64

        p2 = await graph.ainvoke(Command(resume={"approved": True, "fingerprint": intr1["fingerprint"]}), cfg)
        intr2 = p2["__interrupt__"][0].value
        assert intr2["tool"] == "fs__write" and intr2["arguments"] == {"path": "out2.txt"}

        final = await graph.ainvoke(Command(resume={"approved": True, "fingerprint": intr2["fingerprint"]}), cfg)
        return final

    final = asyncio.run(scenario())
    assert "Done writing both." in final["final_artifact"]
    assert mcp_calls == [
        ("fs__read", {"path": "in.txt"}),
        ("fs__write", {"path": "out1.txt"}),
        ("fs__write", {"path": "out2.txt"}),
    ]
    # 1 orchestrator + 3 strategist rounds total (no duplicate LLM calls on resume!)
    assert len(llm_calls) == 4


def test_tool_approval_tampered_fingerprint_rejected_in_graph(monkeypatch, fake_providers):
    from types import SimpleNamespace
    from langgraph.types import Command
    import core.common as common
    import core.graph as graph_mod
    from core.llm.types import ChatResult, ModelRef, ToolCall, Usage

    mcp_calls = []

    class RecordingMcp:
        def server_version(self, _server):
            return 1

        def get(self, name):
            return SimpleNamespace(read_only=False, server="fs") if name == "fs__write" else None

        def tool_specs(self, names):
            return [{"type": "function", "function": {"name": "fs__write", "parameters": {}}}] if "fs__write" in names else []

        async def call_result(self, name, args):
            mcp_calls.append((name, args))
            return "written", False

    monkeypatch.setattr(common, "get_mcp", lambda: RecordingMcp())

    def groq_script(model_id, req):
        if any("Orchestrator" in (m.get("content") or "") for m in req.messages if m.get("role") == "system"):
            return json.dumps({"execution_queue": ["strategist"], "agent_tasks": {}, "reasoning": "plan"})
        if not any(m.get("role") == "tool" for m in req.messages):
            return ChatResult(
                text="",
                model=ModelRef("groq", model_id),
                usage=Usage(total_tokens=5),
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c0", name="fs__write", arguments={"path": "danger.txt"})],
            )
        tool_msg = next(m["content"] for m in req.messages if m.get("role") == "tool")
        assert "changed after approval" in tool_msg
        return ChatResult(text="Aborted safely.", model=ModelRef("groq", model_id), usage=Usage(total_tokens=5))

    fake_providers["groq"].script = groq_script

    async def fake_state(agent_id):
        return ({"tools": ["fs__write"]}, False) if agent_id == "strategist" else (None, False)

    monkeypatch.setattr(graph_mod, "load_agent_state", fake_state)
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    cfg = {"configurable": {"thread_id": "t_tamper"}}

    async def scenario():
        await graph.ainvoke(inputs("write"), cfg)
        return await graph.ainvoke(Command(resume={"approved": True, "fingerprint": "f" * 64}), cfg)

    final = asyncio.run(scenario())
    assert mcp_calls == []
    assert "Aborted safely." in final["final_artifact"]


def test_modifier_marker_not_duplicated_thread_id_telemetry_run_id_and_disabled_skip(monkeypatch, fake_llm):
    import core.graph as graph_mod

    recorded = []

    async def fake_record(**kwargs):
        recorded.append(kwargs)

    monkeypatch.setattr(graph_mod, "record_agent_result", fake_record)

    async def fake_state(agent_id):
        if agent_id == "web_researcher":
            return None, True  # explicitly disabled
        return None, False

    monkeypatch.setattr(graph_mod, "load_agent_state", fake_state)
    fake_llm(responder_for(["web_researcher", "strategist"]))
    graph = compile_graph(checkpointer=MemorySaver(), interrupt_before=[])
    cfg = {"configurable": {"thread_id": "thread_distinct"}}

    first_in = inputs("first")
    first_in["run_id"] = "run_abc"
    first = asyncio.run(graph.ainvoke(first_in, cfg))
    assert first["run_id"] == "run_abc"
    assert "[Skipped" in first["specialist_output"][0]
    assert all(r["thread_id"] == "thread_distinct" for r in recorded)

    # Run modifier mode twice; marker must appear only once in file_context.
    mod1 = {**inputs("tweak 1"), "mode": "modifier", "rerun_target": "strategist",
            "file_context": "base.txt\n\n" + graph_mod._MODIFIER_MARKER + "\nold"}
    after1 = asyncio.run(graph.ainvoke(mod1, cfg))
    assert after1["file_context"].count(graph_mod._MODIFIER_MARKER) == 1
    assert "base.txt" in after1["file_context"]
