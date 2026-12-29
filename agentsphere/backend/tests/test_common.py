"""Agent plumbing on top of core.llm: model ids, the MCP tool loop, streaming."""
import asyncio
from types import SimpleNamespace

import pytest

import core.common as common
from core import events
from core.llm import LLMError
from core.llm.types import ChatResult, ModelRef, ToolCall, Usage


# --- model ids -----------------------------------------------------------------

def test_defaults_are_groq_and_gemini_only():
    for value in (common.DEFAULT_FAST_MODEL, common.DEFAULT_STRONG_MODEL, common.DEFAULT_GEMINI_MODEL):
        assert value.split(":", 1)[0] in {"groq", "gemini"}
        assert "openai" not in value and "gpt" not in value


def test_resolve_model_maps_unknown_and_legacy_to_strong_default():
    strong = common.DEFAULT_STRONG_MODEL.partition(":")[2]
    assert common.resolve_model("claude-opus-5-5") == ("groq", strong)
    assert common.resolve_model(None) == ("groq", strong)
    assert common.resolve_model("groq:openai/gpt-oss-120b") == ("groq", strong)
    assert common.resolve_model("groq:llama-3.1-8b-instant") == ("groq", "llama-3.1-8b-instant")
    assert common.resolve_model("gemini:gemini-2.5-pro") == ("gemini", "gemini-2.5-pro")


def test_model_override_wins(monkeypatch):
    monkeypatch.setenv("MODEL_OVERRIDE", "gemini:gemini-2.5-flash")
    assert common.resolve_model("groq:llama-3.3-70b-versatile") == ("gemini", "gemini-2.5-flash")


def test_legacy_override_name_still_read(monkeypatch):
    monkeypatch.setenv("GROQ_MODEL_OVERRIDE", "groq:qwen/qwen3-32b")
    assert common.resolve_model("gemini:gemini-flash-latest") == ("groq", "qwen/qwen3-32b")


@pytest.mark.parametrize(
    "raw, expected",
    [({"a": 1}, {"a": 1}), ('{"q": "x"}', {"q": "x"}), ("not json", {}), ("[1]", {}), ("", {}), (None, {})],
)
def test_parse_args(raw, expected):
    assert common._parse_args(raw) == expected


def test_require_llm_raises_without_any_key(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    with pytest.raises(common.AgentExecutionError, match="GROQ_API_KEY.*GEMINI_API_KEY"):
        common.require_llm()


def test_require_llm_accepts_gemini_alone(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    assert common.require_llm() == ["gemini"]


# --- tool-calling loop ------------------------------------------------------------

class FakeMcp:
    def __init__(self, tools):
        self.tools = tools  # name -> read_only
        self.called = []

    def get(self, name):
        if name in self.tools:
            return SimpleNamespace(read_only=self.tools[name])
        return None

    def tool_specs(self, names):
        return [{"type": "function", "function": {"name": n, "parameters": {}}} for n in names if n in self.tools]

    async def call(self, name, args):
        self.called.append((name, args))
        return f"result of {name}"


def tool_round(*calls, provider="groq", model="llama-3.1-8b-instant", raw_parts=None):
    return ChatResult(
        text="", model=ModelRef(provider, model), usage=Usage(total_tokens=5), finish_reason="tool_calls",
        tool_calls=[ToolCall(id=f"call_{i}", name=n, arguments=a) for i, (n, a) in enumerate(calls)],
        raw_parts=raw_parts,
    )


def answer(text, tokens=7, finish="stop", provider="groq", model="llama-3.1-8b-instant"):
    return ChatResult(text=text, model=ModelRef(provider, model), usage=Usage(total_tokens=tokens),
                      finish_reason=finish)


def script(fake_providers, *responses, provider="groq"):
    queue = list(responses)
    requests = []

    def run(model_id, req):
        requests.append(req)
        out = queue.pop(0)
        return out(req) if callable(out) else out

    fake_providers[provider].script = run
    return requests


def run_tools(tool_names, temperature=0.7, max_tokens=100, model="groq:llama-3.1-8b-instant"):
    return asyncio.run(common.run_with_tools(
        system_prompt="sys", user_content="do it", model=model,
        temperature=temperature, max_tokens=max_tokens, tool_names=tool_names,
    ))


def test_no_tools_is_a_single_completion(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    requests = script(fake_providers, answer("answer", tokens=42))
    result = run_tools([])
    assert result.artifact == "answer"
    assert result.tokens == 42
    assert result.tool_calls == []
    assert result.model == "groq:llama-3.1-8b-instant"
    assert requests[0].tools is None
    assert requests[0].temperature == 0.7
    assert requests[0].max_tokens == 100


def test_read_only_tool_runs_without_approval(monkeypatch, fake_providers):
    mcp = FakeMcp({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "interrupt", lambda payload: pytest.fail("should not ask"))
    requests = script(fake_providers, tool_round(("web__search", {"q": "groq"})), answer("final"))
    result = run_tools(["web__search"])
    assert result.artifact == "final"
    assert mcp.called == [("web__search", {"q": "groq"})]
    assert result.tool_calls[0]["status"] == "ok"
    assert result.tokens == 12
    assert requests[0].temperature == common.TOOL_TEMPERATURE_CAP
    assert requests[0].tools[0]["function"]["name"] == "web__search"
    assert requests[1].messages[-1] == {
        "role": "tool", "tool_call_id": "call_0", "name": "web__search", "content": "result of web__search",
    }
    assistant = requests[1].messages[-2]
    assert assistant["role"] == "assistant"
    assert assistant["tool_calls"][0]["function"] == {"name": "web__search", "arguments": '{"q": "groq"}'}


def test_gemini_tool_round_keeps_raw_parts_for_the_next_turn(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({"web__search": True}))
    parts = ["thought-signature-part"]
    requests = script(
        fake_providers,
        tool_round(("web__search", {"q": 1}), provider="gemini", model="gemini-flash-latest", raw_parts=parts),
        answer("done", provider="gemini", model="gemini-flash-latest"),
        provider="gemini",
    )
    run_tools(["web__search"], model="gemini:gemini-flash-latest")
    assert requests[1].messages[-2]["_gemini_parts"] == parts


def test_write_tool_asks_for_approval_and_respects_denial(monkeypatch, fake_providers):
    mcp = FakeMcp({"fs__write": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    asked = []
    monkeypatch.setattr(common, "interrupt", lambda payload: asked.append(payload) or {"approved": False})
    script(fake_providers, tool_round(("fs__write", {"path": "a"})), answer("done"))
    result = run_tools(["fs__write"])
    assert asked[0] == {"type": "tool_approval", "tool": "fs__write", "arguments": {"path": "a"}}
    assert mcp.called == []
    assert result.tool_calls[0]["status"] == "denied"


def test_write_tool_runs_when_approved(monkeypatch, fake_providers):
    mcp = FakeMcp({"fs__write": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "interrupt", lambda payload: {"approved": True, "request": payload})
    monkeypatch.setattr(common, "_approved_write", mcp.call)  # direct invocation outside the graph
    script(fake_providers, tool_round(("fs__write", {"path": "a"})), answer("done"))
    result = run_tools(["fs__write"])
    assert mcp.called == [("fs__write", {"path": "a"})]
    assert result.tool_calls[0]["status"] == "ok"
    assert result.tool_calls[0]["read_only"] is False


def test_unassigned_tool_is_refused(monkeypatch, fake_providers):
    mcp = FakeMcp({"web__search": True, "fs__delete": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    script(fake_providers, tool_round(("fs__delete", {})), answer("ok"))
    result = run_tools(["web__search"])
    assert mcp.called == []
    assert result.tool_calls[0]["status"] == "error"


def test_tool_errors_and_timeouts_are_reported_not_raised(monkeypatch, fake_providers):
    class Flaky(FakeMcp):
        async def call(self, name, args):
            if args.get("q") == 1:
                raise asyncio.TimeoutError()
            if args.get("q") == 2:
                raise RuntimeError("server crashed")
            return "ERROR: bad query"

    mcp = Flaky({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    script(fake_providers, tool_round(("web__search", {"q": 1}), ("web__search", {"q": 2}),
                                      ("web__search", {"q": 3})), answer("ok"))
    result = run_tools(["web__search"])
    assert [c["status"] for c in result.tool_calls] == ["error", "error", "error"]


def test_tool_call_limit(monkeypatch, fake_providers):
    mcp = FakeMcp({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "MAX_TOOL_CALLS", 1)
    script(fake_providers, tool_round(("web__search", {"q": 1}), ("web__search", {"q": 2})), answer("ok"))
    result = run_tools(["web__search"])
    assert len(mcp.called) == 1
    assert [c["status"] for c in result.tool_calls] == ["ok", "error"]


def test_step_limit_produces_placeholder_answer(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({"web__search": True}))
    monkeypatch.setattr(common, "MAX_TOOL_STEPS", 1)
    requests = script(fake_providers, tool_round(("web__search", {"q": 1})), tool_round(("web__search", {"q": 2})))
    result = run_tools(["web__search"])
    assert "tool step limit" in result.artifact
    assert requests[1].tools is None    # the last round may not call tools


def test_model_that_rejects_tools_answers_without_them(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({"web__search": True}))

    def reply(req):
        if req.tools:
            return LLMError("tool use is not supported", kind="unsupported_tools")
        return answer("plain answer")

    requests = script(fake_providers, reply, reply)
    result = run_tools(["web__search"])
    assert result.artifact == "plain answer"
    assert [bool(r.tools) for r in requests] == [True, False]


def test_truncation_and_token_estimate(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    script(fake_providers, ChatResult(text="cut off", model=ModelRef("groq", "x"), finish_reason="length"))
    result = run_tools([])
    assert result.truncated is True
    assert result.tokens == 5  # word-count estimate: "sys" + "do it" + "cut off"


def test_failure_on_every_model_becomes_agent_execution_error(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    for provider in fake_providers.values():
        provider.script = lambda model_id, req: LLMError("503 upstream", kind="unavailable", status=503)
    with pytest.raises(common.AgentExecutionError, match="The models are unavailable right now"):
        run_tools([])


def test_falls_over_to_gemini_when_groq_is_down(monkeypatch, fake_providers):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    fake_providers["groq"].script = lambda model_id, req: LLMError("down", kind="unavailable")
    fake_providers["gemini"].script = lambda model_id, req: answer("from gemini", provider="gemini", model=model_id)
    result = run_tools([], model="groq:llama-3.3-70b-versatile")
    assert result.artifact == "from gemini"
    assert result.model == "gemini:gemini-flash-latest"   # same (strong) tier on the other provider


# --- streaming to the UI -------------------------------------------------------------

@pytest.fixture
def emitted(monkeypatch):
    """Capture what nodes would send to LangGraph's custom stream."""
    captured = []
    monkeypatch.setattr(events, "_writer", lambda: captured.append)
    token = events.bind("coder")
    yield captured
    events.unbind(token)


def test_text_streams_to_the_graph_writer(monkeypatch, fake_providers, emitted):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    script(fake_providers, answer("streamed text that is long enough to chunk"))
    run_tools([])
    assert all(e["node"] == "coder" for e in emitted)
    deltas = "".join(e["text"] for e in emitted if e.get("kind") == "delta")
    assert deltas == "streamed text that is long enough to chunk"
    assert any(e.get("kind") == "activity" and e.get("phase") == "model" for e in emitted)


def test_tool_round_text_is_cleared_from_the_live_view(monkeypatch, fake_providers, emitted):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({"web__search": True}))
    thinking = tool_round(("web__search", {"q": 1}))
    thinking.text = "Let me look that up."
    script(fake_providers, thinking, answer("final"))
    run_tools(["web__search"])
    kinds = [e["kind"] for e in emitted if e["kind"] in {"delta", "reset"}]
    assert "reset" in kinds
    after_reset = emitted[max(i for i, e in enumerate(emitted) if e["kind"] == "reset"):]
    assert "".join(e.get("text", "") for e in after_reset) == "final"
    assert any(e.get("phase") == "tool" and e.get("tool") == "web__search" for e in emitted)


@pytest.mark.parametrize("reviewed", [
    None,
    {"type": "tool_approval", "tool": "other", "arguments": {"value": 1}},
    {"type": "tool_approval", "tool": "fs__write", "arguments": {"value": True}},
])
def test_changed_or_unbound_tool_requests_are_denied(reviewed, monkeypatch, fake_providers):
    mcp = FakeMcp({"fs__write": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "interrupt", lambda payload: {"approved": True, "request": reviewed})
    script(fake_providers, tool_round(("fs__write", {"value": 1})), answer("done"))
    result = run_tools(["fs__write"])
    assert mcp.called == []
    assert result.tool_calls[0]["status"] == "denied"
