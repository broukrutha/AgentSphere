"""Model ids, tiers, fallback chains and the chat() router."""
import asyncio

import pytest

from core.llm import models, router
from core.llm.types import ChatRequest, ChatResult, LLMError, ModelRef, Usage

REQ = ChatRequest(messages=[{"role": "user", "content": "hi"}])
_REAL_BACKOFF = router._backoff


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


def test_every_model_failing_raises_with_the_trail(fake_providers):
    for p in fake_providers.values():
        p.script = lambda m, r: LLMError("nope", kind="auth")
    with pytest.raises(LLMError) as err:
        chat()
    assert err.value.kind == "auth"
    assert "groq:llama-3.3-70b-versatile: auth; gemini:gemini-flash-latest: auth" in str(err.value)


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


def test_idle_stream_times_out(monkeypatch):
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
    assert err.value.kind == "timeout" and "went quiet" in str(err.value)


def test_concurrency_is_capped_per_provider(fake_providers, monkeypatch):
    monkeypatch.setenv("GROQ_MAX_CONCURRENCY", "2")
    live = {"now": 0, "peak": 0}
    both_entered = asyncio.Event()

    async def slow(model_id, req):
        live["now"] += 1
        live["peak"] = max(live["peak"], live["now"])
        if live["now"] == 2:
            both_entered.set()
        await asyncio.wait_for(both_entered.wait(), timeout=2.0)
        await asyncio.sleep(0)
        live["now"] -= 1
        return "ok"

    fake_providers["groq"].script = slow

    async def many():
        return await asyncio.gather(*(router.chat(REQ, "groq:llama-3.1-8b-instant") for _ in range(6)))

    results = asyncio.run(many())
    assert [r.text for r in results] == ["ok"] * 6
    assert live["peak"] == 2


def test_real_backoff_values():
    assert _REAL_BACKOFF(0, 3.0) == 3.0
    assert _REAL_BACKOFF(0, 99.0) == 10.0
    assert _REAL_BACKOFF(0, 0.01) == 0.2
    assert _REAL_BACKOFF(0, 0.0) == 0.2
    assert 0.6 <= _REAL_BACKOFF(0, float("nan")) <= 0.9
    assert 0.6 <= _REAL_BACKOFF(0, float("inf")) <= 0.9
    assert 0.6 <= _REAL_BACKOFF(0, None) <= 0.9
    assert _REAL_BACKOFF(10, None) <= 6.3
    assert _REAL_BACKOFF(1000, None) <= 6.3


def test_result_usage_and_truncation_flags():
    r = ChatResult(text="x", model=ModelRef("groq", "m"), usage=Usage(prompt_tokens=3, completion_tokens=4),
                   finish_reason="MAX_TOKENS")
    assert r.usage.total_tokens == 7 and r.truncated
    assert not ChatResult(text="x", model=ModelRef("groq", "m"), finish_reason="stop").truncated
    assert LLMError("x" * 500, kind="timeout").retryable
    assert len(LLMError("line one\nline two").short()) <= 240


# --- Audit regression tests -----------------------------------------------------------

def test_usage_clamps_negatives_and_tool_call_parse_error():
    u = Usage(prompt_tokens=-3, completion_tokens=5, total_tokens=-10)
    assert (u.prompt_tokens, u.completion_tokens, u.total_tokens) == (0, 5, 5)
    from core.llm.types import ToolCall
    tc = ToolCall(id="1", name="t", arguments={}, parse_error="Invalid JSON arguments: bad")
    assert tc.parse_error == "Invalid JSON arguments: bad"


def test_models_parsing_openai_filtering_tiers_warning_bound_and_substitute(monkeypatch):
    assert models.parse_model(123) is None
    assert models.parse_model("gemini:models/") is None
    assert models.parse_model("gemini:MODELS/") is None
    assert models.parse_model("gemini:MODELS/gemini-2.5-flash") == ModelRef("gemini", "gemini-2.5-flash")
    assert models.normalize_model("openai/gpt-4o") is None

    monkeypatch.setenv("MODEL_OVERRIDE", "groq:openai/gpt-oss-120b")
    assert models.override() is None
    monkeypatch.setenv("LLM_FALLBACK_MODELS", "groq:openai/gpt-oss-120b,groq:qwen/qwen3-32b")
    assert [str(r) for r in models._env_fallbacks()] == ["groq:qwen/qwen3-32b"]
    monkeypatch.setenv("GROQ_STRONG_MODEL", "groq:openai/gpt-oss-120b")
    assert str(models.tier_model("groq", "strong")) == "groq:llama-3.3-70b-versatile"
    monkeypatch.setenv("GROQ_FAST_MODEL", "gemini:gemini-2.5-flash")
    assert str(models.tier_model("groq", "fast")) == "groq:llama-3.1-8b-instant"

    # Boundary regex for "8b" must not misclassify 128b/18b/38b as fast
    assert models.tier_of(ModelRef("groq", "llama-128b-instruct")) == "strong"
    assert models.tier_of(ModelRef("groq", "model-18b")) == "strong"
    assert models.tier_of(ModelRef("groq", "model-38b")) == "strong"
    assert models.tier_of(ModelRef("groq", "llama-3.1-8b-instant")) == "fast"

    # pick_substitute: case-insensitive preview/exp, flash beats flash-8b, _NOT_CHAT tightened
    assert models.pick_substitute(
        ModelRef("gemini", "gemini-2.5-flash"),
        ["gemini-2.5-flash-8b", "gemini-2.5-flash-PREVIEW", "gemini-2.5-flash-EXP"],
    ) == "gemini-2.5-flash-PREVIEW"
    assert models.pick_substitute(
        ModelRef("gemini", "gemini-2.5-flash"),
        ["gemini-2.5-flash-8b", "gemini-2.0-flash"],
    ) == "gemini-2.0-flash"
    assert models.pick_substitute(
        ModelRef("groq", "missing"),
        ["delivery-chat-70b", "whisper-large-v3"],
    ) == "delivery-chat-70b"

    # _warned is bounded at _MAX_WARNED
    monkeypatch.setattr(models, "_warned", set())
    for i in range(models._MAX_WARNED + 50):
        models._warn_once(f"bad-{i}", "msg")
    assert len(models._warned) == models._MAX_WARNED


def test_router_unknown_provider_close_all_and_reset_caches(monkeypatch):
    with pytest.raises(ValueError, match="Unknown LLM provider"):
        router.get_provider("openai")

    from core.llm import gemini_provider as gp
    gp._NO_THINKING.add(("gemini-x", "low"))
    closed = {"n": 0}

    class Closable:
        async def aclose(self):
            closed["n"] += 1

    router.set_provider("groq", Closable())
    asyncio.run(router.close_all())
    assert closed["n"] == 1
    assert gp._NO_THINKING == set()


def test_router_set_provider_clears_substitutes_and_dedups_fallback_chain(fake_providers, monkeypatch):
    monkeypatch.setenv("LLM_FALLBACK_MODELS", "groq:qwen/qwen3-32b")
    router._substitutes["groq:llama-3.3-70b-versatile"] = ModelRef("groq", "qwen/qwen3-32b")
    fake_providers["groq"].script = lambda m, r: LLMError("fail", kind="auth")
    fake_providers["gemini"].script = lambda m, r: "gemini ok"
    result, _, _ = chat()
    assert result.text == "gemini ok"
    # qwen/qwen3-32b ran once via substitution, NOT a second time via LLM_FALLBACK_MODELS
    assert [m for m, _ in fake_providers["groq"].calls] == ["qwen/qwen3-32b"]

    router.set_provider("groq", fake_providers["groq"])
    assert "groq:llama-3.3-70b-versatile" not in router._substitutes


def test_router_resets_req_on_substitution_and_avoids_ping_pong(fake_providers, monkeypatch):
    monkeypatch.setenv("LLM_FALLBACK", "false")
    tools = [{"type": "function", "function": {"name": "t", "parameters": {}}}]
    seen_tools = []
    fake_providers["groq"].models = ["llama-3.3-70b-versatile", "qwen/qwen3-32b"]

    def reply(model_id, req):
        seen_tools.append((model_id, bool(req.tools), req.json_mode))
        if model_id == "llama-3.3-70b-versatile":
            if req.tools:
                return LLMError("no tools", kind="unsupported_tools")
            return LLMError("gone", kind="model_missing")
        return "ok"

    fake_providers["groq"].script = reply
    result, events, _ = chat(req=ChatRequest(messages=REQ.messages, tools=tools, json_mode=True))
    assert result.text == "ok"
    # Substitute receives the original request (tools and json_mode restored)!
    assert seen_tools[-1] == ("qwen/qwen3-32b", True, True)
    assert "qwen/qwen3-32b" == router._substitutes["groq:llama-3.3-70b-versatile"].id


def test_router_no_duplicate_model_events_and_json_notice(fake_providers):
    tools = [{"type": "function", "function": {"name": "t", "parameters": {}}}]

    def reply(model_id, req):
        if req.tools:
            return LLMError("no tools", kind="unsupported_tools")
        if req.json_mode:
            return LLMError("no json", kind="unsupported_json")
        return "plain"

    fake_providers["groq"].script = reply
    _, events, _ = chat(req=ChatRequest(messages=REQ.messages, tools=tools, json_mode=True))
    assert kinds(events) == ["model", "notice", "notice"]


def test_router_emits_reset_on_unexpected_provider_error(fake_providers):
    class CrashesMidStream:
        name = "groq"

        async def stream(self, model_id, req, on_delta, heartbeat):
            await on_delta("partial")
            raise RuntimeError("boom")

    router.set_provider("groq", CrashesMidStream())
    fake_providers["gemini"].script = lambda m, r: "recovered"
    result, events, _ = chat()
    assert result.text == "recovered"
    assert {"kind": "reset", "reason": "error", "model": "groq:llama-3.3-70b-versatile"} in events


def test_router_total_timeout_message_and_env_validation(monkeypatch):
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT", "nan")
    assert router._env_float("LLM_REQUEST_TIMEOUT", 180.0) == 180.0
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT", "-5")
    assert router._env_float("LLM_REQUEST_TIMEOUT", 180.0) == 180.0
    monkeypatch.setenv("LLM_MAX_RETRIES", "-1")
    assert router._env_int("LLM_MAX_RETRIES", 1, minimum=0) == 1

    async def slow_forever(beat):
        beat()
        await asyncio.sleep(5)

    with pytest.raises(LLMError, match="exceeded total timeout"):
        asyncio.run(router._watchdog(slow_forever, first=5.0, idle=5.0, total=0.05))


def test_router_exports_override_and_tier_of():
    from core import llm

    assert llm.override is models.override
    assert llm.tier_of is models.tier_of
    assert llm.close_all is router.close_all


def test_router_list_models_lock_ttl_refresh_and_error_safety(fake_providers, monkeypatch):
    monkeypatch.setenv("LLM_FALLBACK", "false")
    calls = {"list": 0}
    gate = asyncio.Event()

    class SlowList:
        name = "groq"

        async def list_models(self):
            calls["list"] += 1
            await asyncio.sleep(0.01)
            gate.set()
            return ["qwen/qwen3-32b"]

        async def stream(self, model_id, req, on_delta, heartbeat):
            if model_id == "missing-model":
                raise LLMError("gone", kind="model_missing")
            return ChatResult(text=f"from {model_id}", model=ModelRef("groq", model_id))

    router.set_provider("groq", SlowList())

    async def call_both():
        return await asyncio.gather(
            router._substitute(ModelRef("groq", "missing-model")),
            router._substitute(ModelRef("groq", "missing-model")),
        )

    results = asyncio.run(call_both())
    assert calls["list"] == 1  # per-provider lock prevented thundering herd
    assert all(str(r) == "groq:qwen/qwen3-32b" for r in results)

    # Refresh triggered when a *listed* model returns model_missing
    router._model_lists["groq"] = ["stale-model", "qwen/qwen3-32b"]
    sub = asyncio.run(router._substitute(ModelRef("groq", "stale-model")))
    assert calls["list"] == 2 and str(sub) == "groq:qwen/qwen3-32b"

    # Non-LLMError in list_models is caught safely
    class ExplodingList:
        async def list_models(self):
            raise RuntimeError("network exploded")

    router.set_provider("groq", ExplodingList())
    assert asyncio.run(router._substitute(ModelRef("groq", "missing"))) is None


def test_router_enforces_deadline_and_semaphore_timeout(fake_providers, monkeypatch):
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT", "0.05")
    monkeypatch.setenv("LLM_FIRST_TOKEN_TIMEOUT", "5.0")
    monkeypatch.setenv("LLM_MAX_RETRIES", "0")
    monkeypatch.setenv("GROQ_MAX_CONCURRENCY", "1")

    async def slow_stream(model_id, req):
        await asyncio.sleep(0.2)
        return "late"

    fake_providers["groq"].script = slow_stream
    fake_providers["gemini"].script = slow_stream

    with pytest.raises(LLMError) as err:
        chat()
    assert err.value.kind == "timeout"

    # Semaphore wait timeout when slot is held past deadline
    async def run_sem_blocked():
        sem = router._semaphore("groq")
        await sem.acquire()
        try:
            await router.chat(REQ, "groq:llama-3.3-70b-versatile", fallback=False)
        finally:
            sem.release()

    with pytest.raises(LLMError, match="concurrency slot"):
        asyncio.run(run_sem_blocked())
