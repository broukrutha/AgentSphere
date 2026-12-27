"""Model ids, tiers, fallback chains and the chat() router."""
import asyncio

import pytest

from core.llm import models, router
from core.llm.types import ChatRequest, ChatResult, LLMError, ModelRef, Usage

REQ = ChatRequest(messages=[{"role": "user", "content": "hi"}])


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch):
    monkeypatch.setattr(router, "_backoff", lambda attempt, retry_after: 0)


def chat(model="groq:llama-3.3-70b-versatile", req=REQ, **kw):
    events, deltas = [], []

    async def on_event(e):
        events.append(e)

    async def on_delta(t):
        deltas.append(t)

    result = asyncio.run(router.chat(req, model, on_delta=on_delta, on_event=on_event, **kw))
    return result, events, "".join(deltas)


def kinds(events):
    return [e["kind"] for e in events]


# --- model ids ------------------------------------------------------------------------

@pytest.mark.parametrize("value, expected", [
    ("groq:llama-3.3-70b-versatile", "groq:llama-3.3-70b-versatile"),
    ("GROQ: llama-3.1-8b-instant", "groq:llama-3.1-8b-instant"),
    ("gemini:gemini-2.5-flash", "gemini:gemini-2.5-flash"),
    ("google:gemini-2.5-pro", "gemini:gemini-2.5-pro"),
    ("gemini:models/gemini-flash-latest", "gemini:gemini-flash-latest"),
    ("models/gemini-2.0-flash", "gemini:gemini-2.0-flash"),
    ("gemini-flash-lite-latest", "gemini:gemini-flash-lite-latest"),
    ("llama-3.3-70b-versatile", "groq:llama-3.3-70b-versatile"),
    ("meta-llama/llama-4-scout-17b-16e-instruct", "groq:meta-llama/llama-4-scout-17b-16e-instruct"),
    ("moonshotai/kimi-k2-instruct", "groq:moonshotai/kimi-k2-instruct"),
    ("groq/compound-mini", "groq:groq/compound-mini"),
    ("openai:gpt-4o", None),
    ("gpt-4o", None),
    ("claude-opus", None),
    ("groq:", None),
    ("", None),
    (None, None),
])
def test_normalize_model(value, expected):
    assert models.normalize_model(value) == expected


def test_legacy_openai_models_are_detected_and_replaced():
    assert models.is_legacy_openai_model(models.parse_model("groq:openai/gpt-oss-120b"))
    assert models.is_legacy_openai_model(models.parse_model("openai/gpt-oss-20b"))
    assert not models.is_legacy_openai_model(models.parse_model("groq:llama-3.3-70b-versatile"))
    assert not models.is_legacy_openai_model(None)
    assert str(models.resolve("groq:openai/gpt-oss-120b")) == "groq:llama-3.3-70b-versatile"


def test_env_defaults_ignore_openai_models(monkeypatch):
    monkeypatch.setenv("DEFAULT_STRONG_MODEL", "groq:openai/gpt-oss-120b")
    monkeypatch.setenv("DEFAULT_FAST_MODEL", "gemini:gemini-flash-lite-latest")
    assert str(models.default_strong()) == "groq:llama-3.3-70b-versatile"
    assert str(models.default_fast()) == "gemini:gemini-flash-lite-latest"


def test_tiers_follow_env(monkeypatch):
    monkeypatch.setenv("GEMINI_STRONG_MODEL", "gemini-2.5-pro")
    monkeypatch.setenv("GROQ_FAST_MODEL", "groq:llama-3.1-8b-instant")
    assert str(models.tier_model("gemini", "strong")) == "gemini:gemini-2.5-pro"
    assert models.tier_of(ModelRef("gemini", "gemini-2.5-pro")) == "strong"
    assert models.tier_of(ModelRef("groq", "llama-3.1-8b-instant")) == "fast"
    assert models.tier_of(ModelRef("groq", "qwen/qwen3-32b")) == "strong"
    assert models.tier_of(ModelRef("gemini", "gemini-2.0-flash-lite")) == "fast"
    assert models.tier_of(ModelRef("gemini", "gemini-2.5-flash")) == "strong"   # "gemini" contains "mini"
    assert models.tier_of(ModelRef("gemini", "gemini-3-pro-preview")) == "strong"


def test_fallback_chain_crosses_providers_with_keys_only(monkeypatch):
    chain = models.fallback_chain(ModelRef("groq", "llama-3.3-70b-versatile"))
    assert [str(m) for m in chain] == ["groq:llama-3.3-70b-versatile", "gemini:gemini-flash-latest"]
    fast = models.fallback_chain(ModelRef("gemini", "gemini-flash-lite-latest"))
    assert [str(m) for m in fast] == ["gemini:gemini-flash-lite-latest", "groq:llama-3.1-8b-instant"]

    monkeypatch.setenv("LLM_FALLBACK_MODELS", "groq:qwen/qwen3-32b, nonsense")
    assert str(models.fallback_chain(ModelRef("groq", "llama-3.3-70b-versatile"))[-1]) == "groq:qwen/qwen3-32b"

    monkeypatch.delenv("GEMINI_API_KEY")
    # A Gemini model without a Gemini key runs on Groq's model of the same tier.
    assert [str(m) for m in models.fallback_chain(ModelRef("gemini", "gemini-2.5-flash"))] == [
        "groq:llama-3.3-70b-versatile", "groq:qwen/qwen3-32b"]
    assert [str(m) for m in models.fallback_chain(ModelRef("groq", "llama-3.3-70b-versatile"))] == [
        "groq:llama-3.3-70b-versatile", "groq:qwen/qwen3-32b"]

    monkeypatch.setenv("LLM_FALLBACK", "false")
    assert len(models.fallback_chain(ModelRef("groq", "llama-3.3-70b-versatile"))) == 1


def test_google_api_key_also_enables_gemini(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY")
    assert not models.has_key("gemini")
    monkeypatch.setenv("GOOGLE_API_KEY", "k")
    assert models.has_key("gemini")


def test_override_forces_every_call(monkeypatch):
    monkeypatch.setenv("MODEL_OVERRIDE", "gemini-2.5-flash")
    assert str(models.resolve("groq:llama-3.1-8b-instant")) == "gemini:gemini-2.5-flash"
    assert str(models.resolve(None)) == "gemini:gemini-2.5-flash"


@pytest.mark.parametrize("missing, available, expected", [
    (ModelRef("groq", "llama-3.3-70b-versatile"),
     ["whisper-large-v3", "openai/gpt-oss-120b", "qwen/qwen3-32b", "moonshotai/kimi-k2-instruct"],
     "moonshotai/kimi-k2-instruct"),
    (ModelRef("groq", "llama-3.1-8b-instant"), ["meta-llama/llama-4-scout-17b-16e-instruct", "x"],
     "meta-llama/llama-4-scout-17b-16e-instruct"),
    (ModelRef("groq", "llama-3.3-70b-versatile"), ["openai/gpt-oss-120b"], "openai/gpt-oss-120b"),
    (ModelRef("gemini", "gemini-flash-latest"),
     ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro", "text-embedding-004",
      "gemini-3-flash-preview"],
     "gemini-3-flash-preview"),
    (ModelRef("gemini", "gemini-flash-lite-latest"), ["gemini-2.0-flash-lite", "gemini-2.5-flash-lite"],
     "gemini-2.5-flash-lite"),
    (ModelRef("gemini", "gemini-2.5-flash"), ["gemini-2.5-flash-preview-05", "gemini-2.5-flash-image",
                                              "gemini-2.0-flash"], "gemini-2.5-flash-preview-05"),
    (ModelRef("groq", "x"), ["whisper-large-v3"], None),
])
def test_pick_substitute(missing, available, expected):
    assert models.pick_substitute(missing, available) == expected


# --- router ------------------------------------------------------------------------------

def test_streams_and_reports_the_model(fake_providers):
    fake_providers["groq"].script = lambda m, r: "hello there, friend"
    result, events, text = chat()
    assert text == result.text == "hello there, friend"
    assert kinds(events) == ["model"]
    assert events[0]["model"] == "groq:llama-3.3-70b-versatile"
    assert result.attempts == [] and result.latency_ms >= 0


def test_retryable_error_is_retried_on_the_same_model(fake_providers):
    replies = [LLMError("slow down", kind="rate_limit", retry_after=1.0), "ok"]
    fake_providers["groq"].script = lambda m, r: replies.pop(0)
    result, events, _ = chat()
    assert result.text == "ok"
    assert kinds(events) == ["model", "retry"]
    assert result.attempts == ["groq:llama-3.3-70b-versatile: rate_limit"]
    assert len(fake_providers["gemini"].calls) == 0


def test_falls_over_to_the_other_provider_after_retries(fake_providers):
    fake_providers["groq"].script = lambda m, r: LLMError("down", kind="unavailable", status=503)
    fake_providers["gemini"].script = lambda m, r: "from gemini"
    result, events, text = chat()
    assert text == "from gemini"
    assert kinds(events) == ["model", "retry", "fallback", "model"]
    assert events[2] == {"kind": "fallback", "model": "gemini:gemini-flash-latest", "provider": "gemini",
                         "reason": "unavailable"}
    assert len(fake_providers["groq"].calls) == 2      # first try + one retry


def test_non_retryable_errors_move_on_immediately(fake_providers):
    fake_providers["groq"].script = lambda m, r: LLMError("bad key", kind="auth", status=401)
    fake_providers["gemini"].script = lambda m, r: "ok"
    result, events, _ = chat()
    assert result.text == "ok"
    assert "retry" not in kinds(events)
    assert len(fake_providers["groq"].calls) == 1


def test_partial_text_from_a_failed_attempt_is_reset(fake_providers):
    class Breaks:
        name = "groq"
        calls = 0

        async def stream(self, model_id, req, on_delta, heartbeat):
            Breaks.calls += 1
            await on_delta("half an ans")
            raise LLMError("connection dropped", kind="error")

    router.set_provider("groq", Breaks())
    fake_providers["gemini"].script = lambda m, r: "complete answer"
    result, events, text = chat()
    assert kinds(events) == ["model", "reset", "fallback", "model"]
    assert result.text == "complete answer"
    assert text == "half an anscomplete answer"   # the UI clears on "reset"


def test_every_model_failing_says_why_and_logs_the_trail(fake_providers, capsys):
    for p in fake_providers.values():
        p.script = lambda m, r: LLMError("nope", kind="auth")
    with pytest.raises(LLMError) as err:
        chat()
    assert err.value.kind == "auth"
    assert str(err.value).startswith("No model accepted its API key")
    assert "groq:llama-3.3-70b-versatile: auth; gemini:gemini-flash-latest: auth" in capsys.readouterr().out


def test_models_failing_for_different_reasons_are_not_lumped_together(fake_providers):
    fake_providers["groq"].script = lambda m, r: LLMError("invalid key", kind="auth")
    fake_providers["gemini"].script = lambda m, r: LLMError("The model is not in this region", kind="bad_request")
    with pytest.raises(LLMError, match="The last one said: The model is not in this region"):
        chat()


def test_no_key_for_any_provider(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY")
    monkeypatch.delenv("GEMINI_API_KEY")
    with pytest.raises(LLMError) as err:
        chat()
    assert err.value.kind == "no_key" and "GROQ_API_KEY" in str(err.value)


def test_fallback_false_stays_on_the_model(fake_providers):
    fake_providers["groq"].script = lambda m, r: LLMError("nope", kind="auth")
    with pytest.raises(LLMError):
        chat(fallback=False)
    assert fake_providers["gemini"].calls == []


def test_missing_model_is_substituted_once_and_remembered(fake_providers):
    fake_providers["groq"].models = ["whisper-large-v3", "qwen/qwen3-32b"]

    def reply(model_id, req):
        if model_id == "llama-3.3-70b-versatile":
            return LLMError("model_not_found", kind="model_missing", status=404)
        return f"answered by {model_id}"

    fake_providers["groq"].script = reply
    result, events, _ = chat()
    assert result.text == "answered by qwen/qwen3-32b"
    assert any(e.get("substituted") for e in events)
    result, _, _ = chat()      # cached: no second 404
    assert [m for m, _ in fake_providers["groq"].calls] == [
        "llama-3.3-70b-versatile", "qwen/qwen3-32b", "qwen/qwen3-32b"]


def test_rejected_tools_and_json_are_dropped_for_one_retry(fake_providers):
    tools = [{"type": "function", "function": {"name": "t", "parameters": {}}}]
    seen = []

    def reply(model_id, req):
        seen.append((bool(req.tools), req.json_mode))
        if req.tools:
            return LLMError("no tools", kind="unsupported_tools")
        if req.json_mode:
            return LLMError("no json", kind="unsupported_json")
        return "plain"

    fake_providers["groq"].script = reply
    result, events, _ = chat(req=ChatRequest(messages=REQ.messages, tools=tools, json_mode=True))
    assert result.text == "plain"
    assert seen == [(True, True), (False, True), (False, False)]
    assert any(e["kind"] == "notice" for e in events)


def test_tool_rejection_does_not_loop_forever(fake_providers):
    fake_providers["groq"].script = lambda m, r: LLMError("no tools", kind="unsupported_tools")
    fake_providers["gemini"].script = lambda m, r: LLMError("no tools", kind="unsupported_tools")
    tools = [{"type": "function", "function": {"name": "t", "parameters": {}}}]
    with pytest.raises(LLMError):
        chat(req=ChatRequest(messages=REQ.messages, tools=tools, json_mode=True))
    assert len(fake_providers["groq"].calls) == 2 and len(fake_providers["gemini"].calls) == 2


def test_a_provider_bug_becomes_an_llm_error(fake_providers):
    def bug(model_id, req):
        raise KeyError("unexpected chunk")

    fake_providers["groq"].script = bug
    fake_providers["gemini"].script = lambda m, r: "ok"
    result, _, _ = chat()
    assert result.text == "ok" and result.attempts == ["groq:llama-3.3-70b-versatile: error"]


def test_stall_before_first_chunk_times_out_and_falls_over(fake_providers, monkeypatch):
    monkeypatch.setenv("LLM_FIRST_TOKEN_TIMEOUT", "0.05")
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")

    class Silent:
        async def stream(self, model_id, req, on_delta, heartbeat):
            await asyncio.sleep(5)

    router.set_provider("groq", Silent())
    fake_providers["gemini"].script = lambda m, r: "fast answer"
    result, events, _ = chat()
    assert result.text == "fast answer"
    assert events[1]["reason"] == "timeout"


def test_idle_stream_times_out(monkeypatch, capsys):
    monkeypatch.setenv("LLM_IDLE_TIMEOUT", "0.05")
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    monkeypatch.setenv("LLM_FALLBACK", "false")

    class GoesQuiet:
        async def stream(self, model_id, req, on_delta, heartbeat):
            heartbeat()
            await on_delta("started")
            await asyncio.sleep(5)

    router.set_provider("groq", GoesQuiet())
    with pytest.raises(LLMError) as err:
        chat()
    assert err.value.kind == "timeout" and "went quiet" in capsys.readouterr().out


def test_concurrency_is_capped_per_provider(fake_providers, monkeypatch):
    monkeypatch.setenv("GROQ_MAX_CONCURRENCY", "2")
    live = {"now": 0, "peak": 0}

    async def slow(model_id, req):
        live["now"] += 1
        live["peak"] = max(live["peak"], live["now"])
        await asyncio.sleep(0.02)
        live["now"] -= 1
        return "ok"

    fake_providers["groq"].script = slow

    async def many():
        return await asyncio.gather(*(router.chat(REQ, "groq:llama-3.1-8b-instant") for _ in range(6)))

    results = asyncio.run(many())
    assert [r.text for r in results] == ["ok"] * 6
    assert live["peak"] == 2


def test_real_backoff_values():
    import importlib

    fresh = importlib.reload(router)
    try:
        assert fresh._backoff(0, 3.0) == 3.0
        assert fresh._backoff(0, 99.0) == 10.0
        assert fresh._backoff(0, 0.01) == 0.2
        assert 0.6 <= fresh._backoff(0, None) <= 0.9
        assert fresh._backoff(10, None) <= 6.3
    finally:
        importlib.reload(router)


def test_result_usage_and_truncation_flags():
    r = ChatResult(text="x", model=ModelRef("groq", "m"), usage=Usage(prompt_tokens=3, completion_tokens=4),
                   finish_reason="MAX_TOKENS")
    assert r.usage.total_tokens == 7 and r.truncated
    assert not ChatResult(text="x", model=ModelRef("groq", "m"), finish_reason="stop").truncated
    assert LLMError("x" * 500, kind="timeout").retryable
    assert len(LLMError("line one\nline two").short()) <= 240
