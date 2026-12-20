"""Grounded deep research: plan, parallel searches, sources, citations, gaps."""
import asyncio
import json

import pytest

import core.common as common
from conftest import grounded
from core import events, research
from core.common import AgentExecutionError
from core.llm import LLMError, Source
from core.llm.types import ChatResult, Grounding, ModelRef, Usage


class NoMcp:
    def tool_specs(self, names):
        return []

    def get(self, name):
        return None


@pytest.fixture(autouse=True)
def no_mcp(monkeypatch):
    from core.llm import router

    monkeypatch.setattr(common, "get_mcp", lambda: NoMcp())
    monkeypatch.setattr(router, "_backoff", lambda attempt, retry_after: 0)


@pytest.fixture
def emitted(monkeypatch):
    captured = []
    monkeypatch.setattr(events, "_writer", lambda: captured.append)
    token = events.bind("web_researcher")
    yield captured
    events.unbind(token)


def src(n, domain="example.com"):
    return Source(title=f"Page {n}", url=f"https://{domain}/{n}", domain=domain)


def research_script(*, plan=("q1", "q2"), follow=(), searches=None, writer="Brief citing [1] and [2]."):
    """One script for both providers, routed by what each request is."""
    searches = searches or {}
    log = {"plan": 0, "gaps": 0, "search": [], "write": []}

    def script(model_id, req):
        system = req.messages[0]["content"]
        user = req.messages[-1]["content"]
        if "plan web research" in system:
            log["plan"] += 1
            assert req.json_mode
            return json.dumps({"queries": list(plan)})
        if "review research findings" in system:
            log["gaps"] += 1
            return json.dumps({"follow_up": list(follow)})
        if "Answer the question using Google Search" in system:
            log["search"].append((model_id, user, req.web_search))
            out = searches.get(user)
            if callable(out):
                out = out(model_id, req)
            if out is None:
                out = grounded(f"About {user}.", [src(user)], supports=[(len(f"About {user}."), [0])])
            return out
        log["write"].append((model_id, user, system))
        return writer

    return script, log


def install(fake_providers, script):
    for provider in fake_providers.values():
        provider.script = script


def run(objective="Compare A and B", **kw):
    return asyncio.run(research.deep_research(
        objective=objective, context=f"Task:\n{objective}", system_prompt="You research.",
        model="gemini:gemini-flash-latest", temperature=0.7, max_tokens=900, tool_names=[], **kw,
    ))


# --- pure helpers ------------------------------------------------------------------------

def test_source_book_dedupes_by_url_and_by_title_for_redirects():
    book = research.SourceBook()
    assert book.add(Source("A", "https://a.com/x/", "a.com")) == 1
    assert book.add(Source("A again", "https://A.com/x#frag", "a.com")) == 1
    redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/"
    assert book.add(Source("b.org", redirect + "111", "b.org")) == 2
    assert book.add(Source("b.org", redirect + "222", "b.org")) == 2
    assert book.add(Source("c.net", redirect + "333", "c.net")) == 3
    assert [s["id"] for s in book.as_list()] == [1, 2, 3]


def test_citations_are_inserted_at_utf8_byte_offsets():
    text = "Café is open. Prices rose."
    first_end = len("Café is open.".encode())
    second_end = len(text.encode())
    out = research.insert_citations(text, [(first_end, [0]), (second_end, [1, 0]), (999, [0])], {0: 1, 1: 2})
    assert out == "Café is open.[1] Prices rose.[1][2]"


def test_citations_never_split_a_character_and_ignore_unknown_chunks():
    text = "日本"
    out = research.insert_citations(text, [(1, [0]), (6, [5])], {0: 3})
    assert out == "日[3]本"
    assert research.insert_citations("x", [], {}) == "x"


@pytest.mark.parametrize("raw, expected", [
    ('{"queries": ["a", "b", "a", ""]}', ["a", "b"]),
    ('```json\n{"queries": ["a"]}\n```', ["a"]),
    ('Sure: {"queries": ["x"]} done', ["x"]),
    ('["p", "q"]', ["p", "q"]),
    ("no json here", []),
    ('{"queries": "one question"}', ["one question"]),
    ('{"queries": 42}', []),
    ('{"other": ["x"]}', []),
])
def test_json_list_is_forgiving(raw, expected):
    assert research._json_list(raw, "queries") == expected


def test_search_backends_follow_keys_and_switches(monkeypatch):
    assert research.search_backends() == ["gemini", "groq"]
    monkeypatch.setenv("RESEARCH_GROQ_SEARCH", "false")
    assert research.search_backends() == ["gemini"]
    monkeypatch.delenv("GEMINI_API_KEY")
    assert research.search_backends() == []


def test_search_models(monkeypatch):
    assert str(research._gemini_search_model()) == "gemini:gemini-flash-latest"
    assert str(research._groq_search_model()) == "groq:groq/compound-mini"
    monkeypatch.setenv("SEARCH_MODEL", "groq:groq/compound")
    assert str(research._groq_search_model()) == "groq:groq/compound"
    assert str(research._gemini_search_model()) == "gemini:gemini-flash-latest"
    monkeypatch.setenv("SEARCH_MODEL", "gemini:gemini-2.5-pro")
    assert str(research._gemini_search_model()) == "gemini:gemini-2.5-pro"


# --- the pipeline ------------------------------------------------------------------------

def test_full_pipeline_plans_searches_in_parallel_and_cites(fake_providers, emitted):
    script, log = research_script()
    install(fake_providers, script)
    result = run()

    assert log["plan"] == 1 and log["gaps"] == 1
    assert sorted(user for _, user, _ in log["search"]) == ["q1", "q2"]
    assert all(model == "gemini-flash-latest" and web for model, _, web in log["search"])
    model, writer_input, writer_system = log["write"][0]
    assert model == "gemini-flash-latest"
    assert "[1] Page q1" in writer_input and "About q1.[1]" in writer_input
    assert "CITATIONS" in writer_system

    assert result.artifact.startswith("Brief citing [1] and [2].")
    assert "## Sources" in result.artifact
    assert "1. [Page q1](https://example.com/q1)" in result.artifact
    assert [s["url"] for s in result.sources] == ["https://example.com/q1", "https://example.com/q2"]
    assert result.model == "gemini:gemini-flash-latest"
    assert result.tokens > 0

    phases = [(e.get("phase"), e.get("status")) for e in emitted if e["kind"] == "activity"]
    assert ("plan", None) in phases and ("write", None) in phases
    assert ("search", "running") in phases and ("search", "done") in phases
    assert [len(e["sources"]) for e in emitted if e["kind"] == "sources"][-1] == 2
    assert all(e["node"] == "web_researcher" for e in emitted)


def test_gap_round_follows_up_once_and_skips_repeats(fake_providers, monkeypatch):
    script, log = research_script(plan=["q1"], follow=["q1", "deeper"])
    install(fake_providers, script)
    result = run()
    assert [user for _, user, _ in log["search"]] == ["q1", "deeper"]
    assert log["gaps"] == 1             # depth 2 means one follow-up round at most
    assert len(result.sources) == 2


def test_breadth_and_depth_limits(fake_providers, monkeypatch):
    monkeypatch.setenv("RESEARCH_BREADTH", "2")
    monkeypatch.setenv("RESEARCH_DEPTH", "1")
    script, log = research_script(plan=["a", "b", "c", "d"], follow=["never"])
    install(fake_providers, script)
    run()
    assert sorted(user for _, user, _ in log["search"]) == ["a", "b"]
    assert log["gaps"] == 0


def test_unparseable_plan_searches_the_objective_itself(fake_providers):
    script, log = research_script()

    def wrapped(model_id, req):
        if "plan web research" in req.messages[0]["content"]:
            return "I would search for things."
        return script(model_id, req)

    install(fake_providers, wrapped)
    run("What is new in Gemini?")
    assert [user for _, user, _ in log["search"]] == ["What is new in Gemini?"]


def test_failed_gemini_search_falls_back_to_groq_compound(fake_providers):
    def groq_reply(model_id, req):
        assert model_id == "groq/compound-mini"
        return ChatResult(text="Groq says see [Docs](https://docs.dev/x) and [Blog](https://blog.dev/y).",
                          model=ModelRef("groq", model_id), usage=Usage(total_tokens=5))

    script, log = research_script(plan=["q1"], searches={})

    def routed(model_id, req):
        if "Google Search" in req.messages[0]["content"]:
            if req.web_search:
                return LLMError("quota", kind="rate_limit")
            return groq_reply(model_id, req)
        return script(model_id, req)

    install(fake_providers, routed)
    result = run()
    assert [s["url"] for s in result.sources] == ["https://docs.dev/x", "https://blog.dev/y"]
    assert "(Sources: [1][2])" in fake_providers["gemini"].calls[-1][1].messages[-1]["content"]


def test_groq_grounding_sources_are_used_when_present(fake_providers):
    script, _ = research_script(plan=["q1"])

    def routed(model_id, req):
        if "Google Search" in req.messages[0]["content"]:
            if req.web_search:
                return LLMError("off", kind="unsupported_search")
            return ChatResult(text="Answer [1].", model=ModelRef("groq", model_id),
                              grounding=Grounding(sources=[src(9, "groq.com")]))
        return script(model_id, req)

    install(fake_providers, routed)
    assert [s["domain"] for s in run().sources] == ["groq.com"]


def test_every_search_failing_is_an_agent_error(fake_providers, emitted):
    script, _ = research_script(plan=["q1"])

    def routed(model_id, req):
        if "Google Search" in req.messages[0]["content"]:
            return LLMError("down", kind="unavailable")
        return script(model_id, req)

    install(fake_providers, routed)
    with pytest.raises(AgentExecutionError, match="Every web search failed"):
        run()
    assert any(e.get("status") == "error" for e in emitted if e["kind"] == "activity")


def test_partial_search_failure_still_writes_a_brief(fake_providers):
    script, _ = research_script(plan=["good", "bad"], searches={"bad": LLMError("x", kind="unavailable")})
    install(fake_providers, script)
    result = run()
    assert [s["url"] for s in result.sources] == ["https://example.com/good"]


def test_model_written_sources_section_is_replaced(fake_providers):
    script, _ = research_script(plan=["q1"], writer="Brief [1].\n\n## References\n- made up link")
    install(fake_providers, script)
    result = run()
    assert "made up link" not in result.artifact
    assert result.artifact.count("## Sources") == 1


def test_without_search_backends_answers_with_an_unverified_note(fake_providers, monkeypatch, emitted):
    monkeypatch.setenv("RESEARCH_GEMINI_SEARCH", "false")
    monkeypatch.setenv("RESEARCH_GROQ_SEARCH", "false")
    script, log = research_script()
    install(fake_providers, script)
    result = run()
    assert log["plan"] == 0 and log["search"] == []
    assert "unverified" in log["write"][0][2]
    assert result.sources == []
    assert any(e.get("phase") == "notice" for e in emitted)


def test_web_researcher_agent_uses_deep_research(fake_providers):
    from core.agents.web_researcher import run_web_researcher

    script, log = research_script(plan=["q1"])
    install(fake_providers, script)
    result = asyncio.run(run_web_researcher({"user_prompt": "Latest on X", "specialist_name": [],
                                             "specialist_output": []}))
    assert log["plan"] == 1 and log["search"]
    assert result.sources and "## Sources" in result.artifact
