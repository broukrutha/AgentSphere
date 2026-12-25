"""Groq and Gemini adapters, driven with SDK-shaped fake clients (no network)."""
import asyncio
from types import SimpleNamespace as NS

import httpx
import pytest

from core.llm import gemini_provider as gp
from core.llm import groq_provider as qp
from core.llm.text import ThinkFilter, strip_think
from core.llm.types import ChatRequest, LLMError


def run(coro):
    return asyncio.run(coro)


class AsyncIter:
    def __init__(self, items):
        self.items = list(items)

    def __aiter__(self):
        return self._gen()

    async def _gen(self):
        for item in self.items:
            yield item


def collect():
    seen = []

    async def on_delta(text):
        seen.append(text)

    return seen, on_delta


# --- <think> filtering --------------------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("<think>plan</think>Answer", "Answer"),
    ("<THINK>a\nb</THINK>\n\nAnswer", "Answer"),
    ("Answer only", "Answer only"),
    ("<think>never closed", ""),
    ("", ""),
])
def test_strip_think(text, expected):
    assert strip_think(text) == expected


@pytest.mark.parametrize("chunks", [
    ["<think>plan</think>Hello world"],
    ["<th", "ink>pl", "an</thi", "nk>Hello", " world"],
    ["<", "t", "h", "i", "n", "k", ">", "x", "<", "/", "think>", "Hello world"],
    ["Hello", " world"],
])
def test_think_filter_handles_tags_split_across_chunks(chunks):
    f = ThinkFilter()
    out = "".join(f.feed(c) for c in chunks) + f.flush()
    assert out == "Hello world"


def test_think_filter_keeps_lookalike_text():
    f = ThinkFilter()
    out = f.feed("a < b and <thin") + f.feed(" crust") + f.flush()
    assert out == "a < b and <thin crust"


# --- Groq ----------------------------------------------------------------------------

def groq_chunk(content=None, tool_calls=None, finish=None, usage=None, executed=None):
    delta = NS(content=content, tool_calls=tool_calls, executed_tools=executed)
    return NS(choices=[NS(delta=delta, finish_reason=finish)], usage=None,
              x_groq=NS(usage=usage) if usage else None)


class FakeGroqClient:
    def __init__(self, chunks=None, error=None, models=()):
        self.kwargs = None
        self._chunks, self._error = chunks or [], error
        self.chat = NS(completions=NS(create=self._create))
        self.models = NS(list=self._list)
        self._models = models

    async def _create(self, **kwargs):
        self.kwargs = kwargs
        if self._error:
            raise self._error
        return AsyncIter(self._chunks)

    async def _list(self):
        return NS(data=[NS(id=m) for m in self._models])


def test_groq_request_shape():
    provider = qp.GroqProvider(client_factory=lambda: None)
    req = ChatRequest(
        messages=[
            {"role": "system", "content": "s"},
            {"role": "assistant", "content": "", "_gemini_parts": ["secret"],
             "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "t", "arguments": {"a": 1}}}]},
            {"role": "tool", "tool_call_id": "c1", "name": "t", "content": "r"},
        ],
        temperature=0.1, max_tokens=99, json_mode=True,
        tools=[{"type": "function", "function": {"name": "t", "parameters": {}}}],
    )
    kw = provider.build_kwargs("qwen/qwen3-32b", req)
    assert kw["max_completion_tokens"] == 99 and kw["stream"] is True
    assert kw["response_format"] == {"type": "json_object"}
    assert kw["tool_choice"] == "auto"
    assert kw["reasoning_format"] == "hidden"
    assert "_gemini_parts" not in kw["messages"][1]
    assert kw["messages"][1]["tool_calls"][0]["function"]["arguments"] == '{"a": 1}'
    plain = provider.build_kwargs("llama-3.1-8b-instant", ChatRequest(messages=[]))
    assert "reasoning_format" not in plain and "tools" not in plain and "response_format" not in plain


def test_groq_streams_text_hides_think_and_reads_usage():
    client = FakeGroqClient([
        groq_chunk("<think>hm"), groq_chunk("m</think>Hel"), groq_chunk("lo"),
        groq_chunk(finish="stop", usage=NS(prompt_tokens=5, completion_tokens=3, total_tokens=8)),
    ])
    beats = []
    seen, on_delta = collect()
    result = run(qp.GroqProvider(lambda: client).stream(
        "llama-3.3-70b-versatile", ChatRequest(messages=[{"role": "user", "content": "hi"}]),
        on_delta, lambda: beats.append(1)))
    assert "".join(seen) == "Hello"
    assert result.text == "Hello"
    assert result.usage.total_tokens == 8
    assert result.finish_reason == "stop"
    assert str(result.model) == "groq:llama-3.3-70b-versatile"
    assert len(beats) == 4


def test_groq_assembles_streamed_tool_calls():
    def tc(index, id=None, name=None, args=None):
        return NS(index=index, id=id, function=NS(name=name, arguments=args))

    client = FakeGroqClient([
        groq_chunk(tool_calls=[tc(0, "call_a", "web__search", '{"q": ')]),
        groq_chunk(tool_calls=[tc(0, args='"groq"}'), tc(1, "call_b", "fs__read", "")]),
        groq_chunk(tool_calls=[tc(1, args="not json")], finish="tool_calls"),
    ])
    result = run(qp.GroqProvider(lambda: client).stream("m", ChatRequest(messages=[]), None, None))
    assert [(c.id, c.name, c.arguments) for c in result.tool_calls] == [
        ("call_a", "web__search", {"q": "groq"}), ("call_b", "fs__read", {}),
    ]


def test_groq_compound_search_results_become_sources():
    executed = [NS(search_results=NS(results=[
        NS(title="Groq docs", url="https://www.groq.com/docs"),
        NS(title=None, url="https://example.org/a"),
        NS(title="dup", url="https://www.groq.com/docs"),
    ]))]
    client = FakeGroqClient([groq_chunk("Answer", executed=executed, finish="stop")])
    result = run(qp.GroqProvider(lambda: client).stream("groq/compound-mini", ChatRequest(messages=[]), None, None))
    assert [(s.title, s.domain) for s in result.grounding.sources] == [
        ("Groq docs", "groq.com"), ("example.org", "example.org"),
    ]


def _status_error(cls, status, message, headers=None):
    response = httpx.Response(status, headers=headers or {}, request=httpx.Request("POST", "https://api.groq.com/x"))
    return cls(message, response=response, body=None)


def test_groq_classifies_sdk_errors():
    import groq

    rate = qp.classify(_status_error(groq.RateLimitError, 429, "slow down", {"retry-after": "2"}))
    assert (rate.kind, rate.retry_after, rate.retryable) == ("rate_limit", 2.0, True)
    assert qp.classify(_status_error(groq.AuthenticationError, 401, "bad key")).kind == "auth"
    assert qp.classify(_status_error(groq.NotFoundError, 404, "The model `x` does not exist")).kind == "model_missing"
    assert qp.classify(_status_error(groq.InternalServerError, 503, "over capacity")).kind == "unavailable"
    assert qp.classify(_status_error(groq.BadRequestError, 400, "tool_use_failed")).kind == "unsupported_tools"
    assert qp.classify(_status_error(groq.BadRequestError, 400, "response_format json_object unsupported")).kind \
        == "unsupported_json"
    assert qp.classify(_status_error(groq.BadRequestError, 400, "context too long")).kind == "bad_request"
    timeout = groq.APITimeoutError(request=httpx.Request("POST", "https://api.groq.com/x"))
    assert qp.classify(timeout).kind == "timeout"
    assert qp.classify(RuntimeError("weird")).kind == "error"


def test_groq_stream_errors_are_classified():
    import groq

    client = FakeGroqClient(error=_status_error(groq.RateLimitError, 429, "slow down"))
    with pytest.raises(LLMError) as err:
        run(qp.GroqProvider(lambda: client).stream("m", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "rate_limit" and err.value.model == "m"


def test_groq_missing_key_is_reported(monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY")
    with pytest.raises(LLMError) as err:
        run(qp.GroqProvider().stream("m", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "no_key"


def test_groq_lists_models():
    client = FakeGroqClient(models=["llama-3.1-8b-instant", "whisper-large-v3"])
    assert run(qp.GroqProvider(lambda: client).list_models()) == ["llama-3.1-8b-instant", "whisper-large-v3"]


# --- Gemini ----------------------------------------------------------------------------

def test_gemini_contents_from_chat_messages():
    system, contents = gp.to_contents([
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": "Find it"},
        {"role": "assistant", "content": "Looking",
         "tool_calls": [{"id": "c1", "function": {"name": "web__search", "arguments": '{"q": "x"}'}},
                        {"id": "c2", "function": {"name": "fs__read", "arguments": ""}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "result 1"},
        {"role": "tool", "tool_call_id": "c2", "content": "result 2"},
        {"role": "user", "content": "thanks"},
    ])
    assert system == "Be brief."
    assert [c.role for c in contents] == ["user", "model", "user", "user"]
    model = contents[1].parts
    assert model[0].text == "Looking"
    assert (model[1].function_call.name, model[1].function_call.args) == ("web__search", {"q": "x"})
    responses = contents[2].parts
    assert [p.function_response.name for p in responses] == ["web__search", "fs__read"]
    assert responses[0].function_response.response == {"result": "result 1"}


def test_gemini_reuses_raw_parts_for_thought_signatures():
    from google.genai import types

    raw = [types.Part(function_call=types.FunctionCall(name="t", args={}), thought_signature=b"sig")]
    _, contents = gp.to_contents([
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": "", "_gemini_parts": raw,
         "tool_calls": [{"id": "c1", "function": {"name": "t", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
    ])
    assert contents[1].parts[0].thought_signature == b"sig"


def test_gemini_config_for_search_tools_json_and_thinking(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    msgs = [{"role": "system", "content": "sys"}, {"role": "user", "content": "u"}]
    search = gp.build_config("gemini-flash-latest", ChatRequest(messages=msgs, json_mode=True, web_search=True))
    assert search.tools[0].google_search is not None
    assert search.response_mime_type is None        # JSON mode cannot combine with search
    assert search.system_instruction == "sys"
    assert search.thinking_config.thinking_level.value == "LOW"

    tools = gp.build_config("gemini-2.5-flash", ChatRequest(
        messages=msgs, tools=[{"type": "function", "function": {
            "name": "web__search", "description": "d", "parameters": {"type": "object"}}}]))
    decl = tools.tools[0].function_declarations[0]
    assert (decl.name, decl.parameters_json_schema) == ("web__search", {"type": "object"})
    assert tools.automatic_function_calling.disable is True
    assert tools.thinking_config.thinking_budget == 512

    json_cfg = gp.build_config("gemini-2.0-flash", ChatRequest(messages=msgs, json_mode=True, max_tokens=77))
    assert json_cfg.response_mime_type == "application/json"
    assert json_cfg.thinking_config is None
    assert json_cfg.max_output_tokens == 77


@pytest.mark.parametrize("mode, model, expected", [
    ("off", "gemini-2.5-flash", ("budget", 0)),
    ("off", "gemini-2.5-pro", ("budget", 128)),
    ("high", "gemini-2.5-flash", ("budget", -1)),
    ("high", "gemini-3-pro-preview", ("level", "HIGH")),
    ("auto", "gemini-2.5-flash", None),
    ("low", "gemini-2.0-flash", None),
])
def test_gemini_thinking_modes(monkeypatch, mode, model, expected):
    monkeypatch.setenv("GEMINI_THINKING", mode)
    cfg = gp.thinking_config(model)
    if expected is None:
        assert cfg is None
    elif expected[0] == "budget":
        assert cfg.thinking_budget == expected[1]
    else:
        assert cfg.thinking_level.value == expected[1]


def test_gemini_grounding_metadata_is_parsed():
    meta = NS(
        grounding_chunks=[NS(web=NS(uri="https://v/1", title="example.com", domain=None)),
                          NS(web=None),
                          NS(web=NS(uri="https://v/2", title="Docs page", domain="docs.dev"))],
        grounding_supports=[NS(segment=NS(end_index=10), grounding_chunk_indices=[0, 2]),
                            NS(segment=NS(end_index=None), grounding_chunk_indices=[1])],
        web_search_queries=["q1"],
    )
    g = gp.parse_grounding(meta)
    assert [(s.title, s.url, s.domain) for s in g.sources] == [
        ("example.com", "https://v/1", "example.com"), ("", "", ""), ("Docs page", "https://v/2", "docs.dev"),
    ]
    assert g.supports == [(10, [0, 2])]
    assert g.queries == ["q1"]
    assert gp.parse_grounding(None) is None
    assert gp.parse_grounding(NS(grounding_chunks=[], grounding_supports=[], web_search_queries=[])) is None


def gemini_chunk(parts=(), finish=None, usage=None, grounding=None, prompt_feedback=None):
    cand = NS(content=NS(parts=list(parts)), finish_reason=finish, grounding_metadata=grounding)
    return NS(candidates=[cand], usage_metadata=usage, prompt_feedback=prompt_feedback)


class FakeGenai:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.calls = []
        self.aio = NS(models=NS(generate_content_stream=self._stream, list=self._list))
        self.listed = []

    async def _stream(self, *, model, contents, config):
        self.calls.append((model, contents, config))
        out = self.responses.pop(0)
        if isinstance(out, Exception):
            raise out
        return AsyncIter(out)

    async def _list(self):
        return AsyncIter(self.listed)


def test_gemini_streams_text_skips_thoughts_and_maps_finish(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    client = FakeGenai([
        gemini_chunk([NS(text="secret reasoning", thought=True, function_call=None)]),
        gemini_chunk([NS(text="Hello ", thought=None, function_call=None)]),
        gemini_chunk([NS(text="world", thought=None, function_call=None)], finish=NS(name="MAX_TOKENS"),
                     usage=NS(prompt_token_count=4, candidates_token_count=2, thoughts_token_count=3,
                              total_token_count=9)),
    ])
    seen, on_delta = collect()
    result = run(gp.GeminiProvider(lambda: client).stream(
        "gemini-flash-latest", ChatRequest(messages=[{"role": "user", "content": "hi"}]), on_delta, None))
    assert "".join(seen) == "Hello world" == result.text
    assert result.truncated and result.finish_reason == "length"
    assert (result.usage.prompt_tokens, result.usage.completion_tokens, result.usage.total_tokens) == (4, 5, 9)
    assert len(result.raw_parts) == 2


def test_gemini_function_calls_and_grounding(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    fc = NS(id=None, name="web__search", args={"q": "x"})
    meta = NS(grounding_chunks=[NS(web=NS(uri="https://v/1", title="a.com", domain=None))],
              grounding_supports=[], web_search_queries=["x"])
    client = FakeGenai([
        gemini_chunk([NS(text=None, thought=None, function_call=fc)], finish="STOP", grounding=meta),
    ])
    result = run(gp.GeminiProvider(lambda: client).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert [(c.id, c.name, c.arguments) for c in result.tool_calls] == [("call_0", "web__search", {"q": "x"})]
    assert result.grounding.sources[0].url == "https://v/1"
    assert client.calls[0][1] == [" "]        # an empty conversation still sends valid contents


def test_gemini_safety_block_without_output_is_an_error(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    client = FakeGenai([gemini_chunk([], finish="SAFETY")])
    with pytest.raises(LLMError) as err:
        run(gp.GeminiProvider(lambda: client).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "bad_request"


def test_gemini_retries_without_thinking_when_the_model_rejects_it(monkeypatch):
    from google.genai import errors

    monkeypatch.setenv("GEMINI_THINKING", "low")
    monkeypatch.setattr(gp, "_NO_THINKING", set())
    rejected = errors.ClientError(400, {"error": {"code": 400, "status": "INVALID_ARGUMENT",
                                                  "message": "Thinking level is not supported for this model."}})
    client = FakeGenai(rejected, [gemini_chunk([NS(text="ok", thought=None, function_call=None)], finish="STOP")])
    provider = gp.GeminiProvider(lambda: client)
    result = run(provider.stream("gemini-x-lite", ChatRequest(messages=[]), None, None))
    assert result.text == "ok"
    assert client.calls[0][2].thinking_config is not None
    assert client.calls[1][2].thinking_config is None
    assert ("gemini-x-lite", "low") in gp._NO_THINKING        # remembered per (model_id, mode)


def test_gemini_classifies_sdk_errors():
    from google.genai import errors

    def client_error(code, message, status="INVALID_ARGUMENT"):
        cls = errors.ServerError if code >= 500 else errors.ClientError
        return cls(code, {"error": {"code": code, "message": message, "status": status}})

    assert gp.classify(client_error(429, "Quota exceeded", "RESOURCE_EXHAUSTED")).kind == "rate_limit"
    assert gp.classify(client_error(400, "API key not valid. Please pass a valid API key.")).kind == "auth"
    assert gp.classify(client_error(403, "denied", "PERMISSION_DENIED")).kind == "auth"
    assert gp.classify(client_error(404, "models/gemini-9 is not found", "NOT_FOUND")).kind == "model_missing"
    assert gp.classify(client_error(503, "The model is overloaded.", "UNAVAILABLE")).kind == "unavailable"
    assert gp.classify(client_error(400, "Search Grounding is not supported.")).kind == "unsupported_search"
    assert gp.classify(client_error(400, "Function calling is not enabled for this model")).kind == "unsupported_tools"
    assert gp.classify(client_error(400, "JSON mode is not enabled")).kind == "unsupported_json"
    assert gp.classify(client_error(400, "Request contains an invalid argument.")).kind == "bad_request"
    assert gp.classify(httpx.ReadTimeout("slow")).kind == "timeout"
    assert gp.classify(httpx.ConnectError("refused")).kind == "unavailable"


def test_gemini_lists_only_generate_content_models():
    client = FakeGenai()
    client.listed = [NS(name="models/gemini-2.5-flash", supported_actions=["generateContent"]),
                     NS(name="models/text-embedding-004", supported_actions=["embedContent"]),
                     NS(name="models/gemini-flash-latest", supported_actions=None)]
    assert run(gp.GeminiProvider(lambda: client).list_models()) == ["gemini-2.5-flash", "gemini-flash-latest"]


def test_gemini_missing_key_is_reported(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY")
    with pytest.raises(LLMError) as err:
        run(gp.GeminiProvider().stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "no_key"


# --- Audit regression tests -----------------------------------------------------------

def test_think_filter_unicode_expansion_and_whitespace_alignment():
    # Turkish capital dotted I expands from 1 char to 2 chars under .lower().
    f = ThinkFilter()
    chunks = ["İstanbul <think>İİİ</think>", "\n\nAnswer", " after"]
    out = "".join(f.feed(c) for c in chunks) + f.flush()
    assert out == "İstanbul Answer after"
    assert strip_think("İstanbul <think>İİİ</think>\n\nAnswer after") == "İstanbul Answer after"

    # Leading whitespace after </think> is stripped even across chunk boundaries.
    f2 = ThinkFilter()
    assert (f2.feed("<think>a</think>") + f2.feed("   ") + f2.feed("\nNext") + f2.flush()) == "Next"

    # Mid-response think block strips whitespace after </think>, matching strip_think.
    f3 = ThinkFilter()
    raw = "Para 1.\n\n<think>hmm</think>\n\nPara 2."
    assert (f3.feed("Para 1.\n\n<think>hmm</think>") + f3.feed("\n\nPara 2.") + f3.flush()) == strip_think(raw)


def test_groq_tool_call_parse_error_index_none_and_skip_empty_name():
    def tc(index, id=None, name=None, args=None):
        return NS(index=index, id=id, function=NS(name=name, arguments=args))

    client = FakeGroqClient([
        groq_chunk(tool_calls=[
            tc(None, "c0", "bad_json", "{truncated"),
            tc(None, "c1", "non_dict", "[1, 2]"),
            tc(None, "c2", "", "{}"),
        ], finish="tool_calls"),
    ])
    result = run(qp.GroqProvider(lambda: client).stream("m", ChatRequest(messages=[]), None, None))
    assert [c.name for c in result.tool_calls] == ["bad_json", "non_dict"]
    assert result.tool_calls[0].arguments == {} and result.tool_calls[0].parse_error
    assert "Invalid JSON arguments" in result.tool_calls[0].parse_error
    assert result.tool_calls[1].arguments == {} and "expected object" in result.tool_calls[1].parse_error


def test_groq_stream_and_client_close_and_callback_isolation():
    closed = {"stream": 0, "client": 0}

    class ClosingStream(AsyncIter):
        async def close(self):
            closed["stream"] += 1

    class ClosingClient(FakeGroqClient):
        async def _create(self, **kwargs):
            return ClosingStream(self._chunks)

        async def close(self):
            closed["client"] += 1

    client = ClosingClient([groq_chunk("hi", finish="stop")])
    provider = qp.GroqProvider(lambda: client)

    async def boom(_text):
        raise ValueError("ui bug")

    with pytest.raises(ValueError, match="ui bug"):
        run(provider.stream("m", ChatRequest(messages=[]), boom, None))
    assert closed["stream"] == 1
    run(provider.aclose())
    assert closed["client"] == 1


def test_groq_classify_413_decommissioned_httpx_and_retry_after_date():
    import groq
    from datetime import datetime, timedelta, timezone
    from email.utils import format_datetime

    assert qp.classify(_status_error(groq.APIStatusError, 413, "Request too large for tool call")).kind == "bad_request"
    assert qp.classify(_status_error(groq.APIStatusError, 413, "TPM limit exceeded (tokens per minute)")).kind == "rate_limit"
    assert qp.classify(_status_error(groq.BadRequestError, 400, "The model was model_decommissioned")).kind == "model_missing"
    assert qp.classify(httpx.WriteTimeout("w")).kind == "timeout"
    assert qp.classify(httpx.ConnectError("c")).kind == "unavailable"
    assert qp.classify(_status_error(groq.RateLimitError, 429, "slow", {"Retry-After": "nan"})).retry_after is None

    future = datetime.now(timezone.utc) + timedelta(seconds=30)
    ra = qp.classify(_status_error(groq.RateLimitError, 429, "slow", {"Retry-After": format_datetime(future)}))
    assert ra.retry_after is not None and 20.0 <= ra.retry_after <= 35.0
    assert qp._domain("https://WWW.Example.COM:8443/path?q=1") == "example.com"


def test_groq_clean_messages_none_args_and_list_models_dict():
    cleaned = qp._clean_messages([{
        "role": "assistant", "content": "",
        "tool_calls": [{"id": "c1", "function": {"name": "t", "arguments": None}}],
    }])
    assert cleaned[0]["tool_calls"][0]["function"]["arguments"] == "{}"

    class DictModelsClient(FakeGroqClient):
        async def _list(self):
            return {"data": [{"id": "m1"}, {"id": ""}, {}]}

    assert run(qp.GroqProvider(lambda: DictModelsClient()).list_models()) == ["m1"]


def test_groq_client_invalidated_on_env_change(monkeypatch):
    created = []

    class DummyAsyncGroq:
        def __init__(self, **kwargs):
            created.append(kwargs)

    fake_mod = NS(AsyncGroq=DummyAsyncGroq)
    monkeypatch.setitem(__import__("sys").modules, "groq", fake_mod)
    monkeypatch.setenv("GROQ_API_KEY", "k1")
    monkeypatch.delenv("GROQ_BASE_URL", raising=False)
    p = qp.GroqProvider()
    p._get_client()
    p._get_client()
    assert len(created) == 1
    monkeypatch.setenv("GROQ_API_KEY", "k2")
    p._get_client()
    assert len(created) == 2
    monkeypatch.setenv("GROQ_BASE_URL", "https://proxy.example")
    p._get_client()
    assert len(created) == 3


def test_gemini_tightened_400_and_retry_delay_and_thinking_cap(monkeypatch):
    from google.genai import errors

    def client_error(code, message, status="INVALID_ARGUMENT"):
        return errors.ClientError(code, {"error": {"code": code, "message": message, "status": status}})

    assert gp.classify(client_error(400, "Invalid JSON payload received.")).kind == "bad_request"
    assert gp.classify(client_error(400, "Invalid tool schema property type")).kind == "bad_request"
    assert gp.classify(client_error(400, "search query malformed")).kind == "bad_request"
    assert gp.classify(client_error(400, "Thinking budget must be <= 24576")).kind == "unsupported_thinking"
    err_429 = client_error(429, "Quota exceeded. retryDelay: 4.5s", "RESOURCE_EXHAUSTED")
    assert gp.classify(err_429).retry_after == 4.5

    monkeypatch.setenv("GEMINI_THINKING", "low")
    gp.reset_caches()
    assert gp.thinking_config("gemini-2.5-flash", max_tokens=512) is None
    assert gp.thinking_config("gemini-2.5-flash", max_tokens=600).thinking_budget == 344
    assert gp.thinking_config("gemini-2.5-flash", max_tokens=2048).thinking_budget == 512


def test_gemini_prompt_feedback_block_malformed_fc_grounding_merge_and_close(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    closed = {"stream": 0, "pager": 0}

    class ClosingIter(AsyncIter):
        def __init__(self, items, key):
            super().__init__(items)
            self._key = key

        async def aclose(self):
            closed[self._key] += 1

    class ClosingGenai(FakeGenai):
        async def _stream(self, *, model, contents, config):
            out = self.responses.pop(0)
            return ClosingIter(out, "stream")

        async def _list(self):
            return ClosingIter(self.listed, "pager")

    # prompt_feedback.block_reason with no output -> bad_request
    c1 = ClosingGenai([NS(candidates=[], usage_metadata=None, prompt_feedback=NS(block_reason="SAFETY"))])
    with pytest.raises(LLMError) as err:
        run(gp.GeminiProvider(lambda: c1).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "bad_request"
    assert closed["stream"] == 1

    # MALFORMED_FUNCTION_CALL with empty output -> bad_request
    c2 = ClosingGenai([gemini_chunk([], finish="MALFORMED_FUNCTION_CALL")])
    with pytest.raises(LLMError) as err:
        run(gp.GeminiProvider(lambda: c2).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert err.value.kind == "bad_request"

    # Grounding metadata merges across chunks + tool_use_prompt_token_count included
    gm1 = NS(
        grounding_chunks=[NS(web=NS(uri="https://www.example.com/a", title=None, domain=None))],
        grounding_supports=[],
        web_search_queries=["q1"],
    )
    gm2 = NS(
        grounding_chunks=[],
        grounding_supports=[NS(segment=NS(end_index=5), grounding_chunk_indices=[0, True])],
        web_search_queries=["q2"],
    )
    c3 = ClosingGenai([
        gemini_chunk([NS(text="Hello", thought=None, function_call=None)], grounding=gm1),
        gemini_chunk([], grounding=gm2, finish="STOP",
                     usage=NS(prompt_token_count=3, tool_use_prompt_token_count=2,
                              candidates_token_count=4, thoughts_token_count=1, total_token_count=0)),
    ])
    res = run(gp.GeminiProvider(lambda: c3).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert res.grounding is not None
    assert [(s.url, s.domain) for s in res.grounding.sources] == [("https://www.example.com/a", "example.com")]
    assert res.grounding.supports == [(5, [0])]  # bool True rejected
    assert res.grounding.queries == ["q1", "q2"]
    assert res.usage.prompt_tokens == 5
    assert res.usage.total_tokens == 10

    # List pager closed cleanly
    c3.listed = [NS(name="models/gemini-2.5-flash", supported_actions=["generateContent"])]
    assert run(gp.GeminiProvider(lambda: c3).list_models()) == ["gemini-2.5-flash"]
    assert closed["pager"] == 1


def test_gemini_parse_grounding_rejects_non_http_and_bool():
    meta = NS(
        grounding_chunks=[
            NS(web=NS(uri="javascript:alert(1)", title="bad", domain=None)),
            NS(web=NS(uri="https://docs.example.org/p", title="Docs", domain=None)),
        ],
        grounding_supports=[NS(segment=NS(end_index=4), grounding_chunk_indices=[True, False, 1])],
        web_search_queries=[],
    )
    g = gp.parse_grounding(meta)
    assert g.sources[0].url == ""
    assert (g.sources[1].url, g.sources[1].domain) == ("https://docs.example.org/p", "docs.example.org")
    assert g.supports == [(4, [1])]


def test_gemini_emits_reset_before_retrying_without_thinking_after_partial_output(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    gp.reset_caches()
    events = []
    calls = {"n": 0}

    class PartialThenFail(FakeGenai):
        async def _stream(self, *, model, contents, config):
            calls["n"] += 1
            if calls["n"] == 1:
                async def gen():
                    yield gemini_chunk([NS(text="partial", thought=None, function_call=None)])
                    raise LLMError("thinking rejected", kind="unsupported_thinking")
                return gen()
            return AsyncIter([gemini_chunk([NS(text="clean", thought=None, function_call=None)], finish="STOP")])

    async def on_event(ev):
        events.append(ev)

    seen, on_delta = collect()
    res = run(gp.GeminiProvider(lambda: PartialThenFail()).stream(
        "gemini-x-test", ChatRequest(messages=[]), on_delta, None, on_event=on_event))
    assert res.text == "clean"
    assert events == [{"kind": "reset", "reason": "unsupported_thinking", "model": "gemini:gemini-x-test"}]
    gp.reset_caches()


def test_gemini_callback_error_not_classified_and_env_nan_timeout_safe(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT", "nan")
    assert gp._env_timeout() == 180.0

    client = FakeGenai([gemini_chunk([NS(text="ok", thought=None, function_call=None)], finish="STOP")])

    async def bad_delta(_text):
        raise RuntimeError("consumer crashed")

    with pytest.raises(RuntimeError, match="consumer crashed"):
        run(gp.GeminiProvider(lambda: client).stream("gemini-flash-latest", ChatRequest(messages=[]), bad_delta, None))


def test_gemini_grounding_preserves_leading_whitespace_without_think_tag(monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING", "low")
    gm = NS(
        grounding_chunks=[NS(web=NS(uri="https://example.com", title="ex", domain="example.com"))],
        grounding_supports=[NS(segment=NS(end_index=7), grounding_chunk_indices=[0])],
        web_search_queries=["q"],
    )
    client = FakeGenai([gemini_chunk([NS(text="  Hello", thought=None, function_call=None)], finish="STOP", grounding=gm)])
    res = run(gp.GeminiProvider(lambda: client).stream("gemini-flash-latest", ChatRequest(messages=[]), None, None))
    assert res.text == "  Hello"
