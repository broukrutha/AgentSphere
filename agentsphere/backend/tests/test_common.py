"""LLM client plumbing: model resolution, fallbacks and the tool-calling loop."""
import asyncio
import json
from types import SimpleNamespace

import pytest

import core.common as common
from conftest import fake_completion


# --- model ids -----------------------------------------------------------------

@pytest.mark.parametrize(
    "value, expected",
    [
        ("groq:openai/gpt-oss-20b", "groq:openai/gpt-oss-20b"),
        ("GROQ: llama-3.1-8b-instant", "groq:llama-3.1-8b-instant"),
        ("llama-3.3-70b-versatile", "groq:llama-3.3-70b-versatile"),
        ("openai/gpt-oss-120b", "groq:openai/gpt-oss-120b"),
        ("qwen/qwen3-32b", "groq:qwen/qwen3-32b"),
        ("gemini:gemini-2.5-flash", None),
        ("gpt-4o", None),
        ("groq:", None),
        ("", None),
    ],
)
def test_normalize_groq_model(value, expected):
    assert common.normalize_groq_model(value) == expected


def test_resolve_model_coerces_unknown_to_fast_default():
    fast_id = common.DEFAULT_FAST_MODEL.partition(":")[2]
    assert common.resolve_model("claude-opus-5-5") == ("groq", fast_id)
    assert common.resolve_model(None) == ("groq", fast_id)
    assert common.resolve_model("groq:llama-3.1-8b-instant") == ("groq", "llama-3.1-8b-instant")


def test_model_override_wins(monkeypatch):
    monkeypatch.setenv("GROQ_MODEL_OVERRIDE", "groq:qwen/qwen3-32b")
    assert common.resolve_model("groq:openai/gpt-oss-120b") == ("groq", "qwen/qwen3-32b")


# --- argument parsing -----------------------------------------------------------

@pytest.mark.parametrize(
    "raw, expected",
    [({"a": 1}, {"a": 1}), ('{"q": "x"}', {"q": "x"}), ("not json", {}), ("[1]", {}), ("", {}), (None, {})],
)
def test_parse_args(raw, expected):
    assert common._parse_args(raw) == expected


# --- unavailable-model fallback -------------------------------------------------

class _NotFound(Exception):
    status_code = 404


def test_is_model_missing_detection():
    assert common._is_model_missing(_NotFound("x"))
    assert common._is_model_missing(Exception("Error: model_not_found"))
    assert common._is_model_missing(Exception("The model `x` does not exist"))
    assert not common._is_model_missing(Exception("rate limit"))


def test_pick_available_prefers_known_chat_models(monkeypatch):
    monkeypatch.setattr(common, "_available_models", ["whisper-large-v3", "llama-3.3-70b-versatile", "zzz-model"])
    assert common._pick_available("openai/gpt-oss-120b") == "llama-3.3-70b-versatile"
    assert common._pick_available("llama-3.3-70b-versatile") == "zzz-model"


def test_unavailable_model_is_substituted_and_cached(monkeypatch):
    monkeypatch.setattr(common, "_substitutes", {})
    monkeypatch.setattr(common, "_pick_available", lambda missing: "llama-3.3-70b-versatile")
    seen = []

    def fake_call(model_id, kwargs):
        seen.append(model_id)
        if model_id == "openai/gpt-oss-120b":
            raise _NotFound("model_not_found")
        return fake_completion("ok")

    monkeypatch.setattr(common, "_call", fake_call)
    client = common.get_client()
    client.chat.completions.create(model="groq:openai/gpt-oss-120b", messages=[])
    client.chat.completions.create(model="groq:openai/gpt-oss-120b", messages=[])
    assert seen == ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "llama-3.3-70b-versatile"]


def test_other_errors_are_not_swallowed(monkeypatch):
    def boom(model_id, kwargs):
        raise RuntimeError("rate limited")

    monkeypatch.setattr(common, "_call", boom)
    with pytest.raises(RuntimeError):
        common.get_client().chat.completions.create(model="groq:llama-3.1-8b-instant", messages=[])


def test_reasoning_effort_only_for_gpt_oss(monkeypatch):
    captured = []
    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **kw: captured.append(kw)))
    )
    monkeypatch.setattr(common, "_get_groq_client", lambda: fake_client)
    common._call("openai/gpt-oss-20b", {"messages": []})
    common._call("llama-3.1-8b-instant", {"messages": []})
    assert captured[0]["extra_body"]["reasoning_effort"] == "low"
    assert "extra_body" not in captured[1]


def test_require_token_raises_without_key(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    with pytest.raises(common.AgentExecutionError, match="GROQ_API_KEY"):
        common.require_token()


# --- tool-calling loop ------------------------------------------------------------

class FakeMcp:
    def __init__(self, tools):
        self.tools = tools  # name -> read_only
        self.called = []

    def get(self, name):
        if name in self.tools:
            return SimpleNamespace(read_only=self.tools[name])
        return None

    def openai_specs(self, names):
        return [{"type": "function", "function": {"name": n, "parameters": {}}} for n in names if n in self.tools]

    async def call(self, name, args):
        self.called.append((name, args))
        return f"result of {name}"


def tool_call_completion(*calls):
    tool_calls = [
        SimpleNamespace(id=f"call_{i}", function=SimpleNamespace(name=name, arguments=json.dumps(args)))
        for i, (name, args) in enumerate(calls)
    ]
    message = SimpleNamespace(content="", tool_calls=tool_calls)
    return SimpleNamespace(
        choices=[SimpleNamespace(message=message, finish_reason="tool_calls")],
        usage=SimpleNamespace(total_tokens=5),
    )


def script(monkeypatch, *responses):
    queue = list(responses)
    requests = []

    def fake_call(model_id, kwargs):
        requests.append(kwargs)
        return queue.pop(0)

    monkeypatch.setattr(common, "_call", fake_call)
    return requests


def run_tools(tool_names, temperature=0.7, max_tokens=100):
    return asyncio.run(common.run_with_tools(
        system_prompt="sys", user_content="do it", model="groq:llama-3.1-8b-instant",
        temperature=temperature, max_tokens=max_tokens, tool_names=tool_names,
    ))


def test_no_tools_is_a_single_completion(monkeypatch):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    requests = script(monkeypatch, fake_completion("answer", tokens=42))
    result = run_tools([])
    assert result.artifact == "answer"
    assert result.tokens == 42
    assert result.tool_calls == []
    assert "tools" not in requests[0]
    assert requests[0]["temperature"] == 0.7


def test_read_only_tool_runs_without_approval(monkeypatch):
    mcp = FakeMcp({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "interrupt", lambda payload: pytest.fail("should not ask"))
    requests = script(
        monkeypatch,
        tool_call_completion(("web__search", {"q": "groq"})),
        fake_completion("final", tokens=7),
    )
    result = run_tools(["web__search"])
    assert result.artifact == "final"
    assert mcp.called == [("web__search", {"q": "groq"})]
    assert result.tool_calls[0]["status"] == "ok"
    assert result.tokens == 12
    assert requests[0]["temperature"] == common.TOOL_TEMPERATURE_CAP
    assert requests[1]["messages"][-1] == {"role": "tool", "tool_call_id": "call_0", "content": "result of web__search"}


def test_write_tool_asks_for_approval_and_respects_denial(monkeypatch):
    mcp = FakeMcp({"fs__write": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    asked = []
    monkeypatch.setattr(common, "interrupt", lambda payload: asked.append(payload) or {"approved": False})
    script(monkeypatch, tool_call_completion(("fs__write", {"path": "a"})), fake_completion("done"))
    result = run_tools(["fs__write"])
    assert asked[0] == {"type": "tool_approval", "tool": "fs__write", "arguments": {"path": "a"}}
    assert mcp.called == []
    assert result.tool_calls[0]["status"] == "denied"


def test_write_tool_runs_when_approved(monkeypatch):
    mcp = FakeMcp({"fs__write": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "interrupt", lambda payload: {"approved": True})
    script(monkeypatch, tool_call_completion(("fs__write", {"path": "a"})), fake_completion("done"))
    result = run_tools(["fs__write"])
    assert mcp.called == [("fs__write", {"path": "a"})]
    assert result.tool_calls[0]["status"] == "ok"


def test_unassigned_tool_is_refused(monkeypatch):
    mcp = FakeMcp({"web__search": True, "fs__delete": False})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    script(monkeypatch, tool_call_completion(("fs__delete", {})), fake_completion("ok"))
    result = run_tools(["web__search"])
    assert mcp.called == []
    assert result.tool_calls[0]["status"] == "error"


def test_tool_call_limit(monkeypatch):
    mcp = FakeMcp({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "MAX_TOOL_CALLS", 1)
    script(
        monkeypatch,
        tool_call_completion(("web__search", {"q": 1}), ("web__search", {"q": 2})),
        fake_completion("ok"),
    )
    result = run_tools(["web__search"])
    assert len(mcp.called) == 1
    assert [c["status"] for c in result.tool_calls] == ["ok", "error"]


def test_step_limit_produces_placeholder_answer(monkeypatch):
    mcp = FakeMcp({"web__search": True})
    monkeypatch.setattr(common, "get_mcp", lambda: mcp)
    monkeypatch.setattr(common, "MAX_TOOL_STEPS", 1)
    script(
        monkeypatch,
        tool_call_completion(("web__search", {"q": 1})),
        tool_call_completion(("web__search", {"q": 2})),
    )
    result = run_tools(["web__search"])
    assert "tool step limit" in result.artifact


def test_falls_back_when_provider_rejects_tools(monkeypatch):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({"web__search": True}))
    calls = []

    def fake_call(model_id, kwargs):
        calls.append(kwargs)
        if "tools" in kwargs:
            raise RuntimeError("this model does not support tool use")
        return fake_completion("plain answer")

    monkeypatch.setattr(common, "_call", fake_call)
    result = run_tools(["web__search"])
    assert result.artifact == "plain answer"
    assert result.tool_calls[0]["status"] == "tools_unsupported"


def test_truncation_and_token_fallback(monkeypatch):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))
    message = SimpleNamespace(content="cut off", tool_calls=None)
    response = SimpleNamespace(choices=[SimpleNamespace(message=message, finish_reason="length")], usage=None)
    script(monkeypatch, response)
    result = run_tools([])
    assert result.truncated is True
    assert result.tokens == 3  # word-count fallback: "sys" + "do it"


def test_llm_failure_becomes_agent_execution_error(monkeypatch):
    monkeypatch.setattr(common, "get_mcp", lambda: FakeMcp({}))

    def boom(model_id, kwargs):
        raise RuntimeError("503 upstream")

    monkeypatch.setattr(common, "_call", boom)
    with pytest.raises(common.AgentExecutionError, match="503"):
        run_tools([])
