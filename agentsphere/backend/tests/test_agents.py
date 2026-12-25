"""Specialist configuration: boundaries, defaults and the shared runner."""
import asyncio

import pytest

from core.agents import (
    AGENT_DEFAULTS,
    AGENT_REGISTRY,
    CODING_BOUNDARY,
    DESIGNER_BOUNDARY,
    NON_CODING_BOUNDARY,
    _LEGACY_NON_CODING,
    apply_boundary,
    boundary_for,
)
from core.agents import _base
from core.common import DEFAULT_FAST_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_STRONG_MODEL
from core.registry import reset_agent_config, set_agent_config


def test_defaults_cover_every_registered_agent():
    assert set(AGENT_DEFAULTS) == set(AGENT_REGISTRY)


# Gemini where long context, grounding or big outputs matter; Groq where
# speed matters most.
EXPECTED_DEFAULTS = {
    "web_researcher": DEFAULT_GEMINI_MODEL,
    "coder": DEFAULT_GEMINI_MODEL,
    "data_analyst": DEFAULT_GEMINI_MODEL,
    "designer_architect": DEFAULT_GEMINI_MODEL,
    "strategist": DEFAULT_STRONG_MODEL,
    "communications": DEFAULT_STRONG_MODEL,
    "qa_reviewer": DEFAULT_STRONG_MODEL,
    "file_manager": DEFAULT_FAST_MODEL,
    "memory_archivist": DEFAULT_FAST_MODEL,
}


@pytest.mark.parametrize("agent", sorted(AGENT_REGISTRY))
def test_default_models_are_groq_or_gemini(agent):
    model = AGENT_DEFAULTS[agent]["model"]
    assert model == EXPECTED_DEFAULTS[agent]
    assert model.split(":", 1)[0] in {"groq", "gemini"}
    assert "openai/" not in model
    assert 0 <= AGENT_DEFAULTS[agent]["temperature"] <= 2


def test_boundary_per_agent_kind():
    assert boundary_for("coder") == CODING_BOUNDARY
    assert boundary_for("designer_architect") == DESIGNER_BOUNDARY
    assert boundary_for("strategist") == NON_CODING_BOUNDARY


def test_apply_boundary_is_idempotent():
    once = apply_boundary("coder", "You write code.")
    assert apply_boundary("coder", once) == once
    assert once.endswith(CODING_BOUNDARY)


def test_apply_boundary_replaces_legacy_text():
    legacy = "You plan things." + _LEGACY_NON_CODING
    updated = apply_boundary("strategist", legacy)
    assert updated == "You plan things." + NON_CODING_BOUNDARY
    assert updated.count("CRITICAL") == 1


def test_apply_boundary_switches_kind():
    as_writer = apply_boundary("communications", "Base.")
    assert apply_boundary("coder", as_writer) == "Base." + CODING_BOUNDARY


def test_previous_outputs_skip_denied_and_truncate(monkeypatch):
    monkeypatch.setattr(_base, "MAX_PREVIOUS_CHARS", 4000)
    state = {
        "specialist_name": ["coder", "strategist", "qa_reviewer"],
        "specialist_output": ["[Skipped — denied]", "x" * 5000, "short"],
    }
    text = _base._previous_outputs(state)
    assert "coder" not in text
    assert "...[truncated for length]" in text
    assert "--- Output from qa reviewer ---\nshort" in text


def test_previous_outputs_empty():
    assert _base._previous_outputs({}) == ""


def test_user_content_includes_context_sections():
    content = _base._build_user_content({
        "user_prompt": "Build it",
        "file_context": "--- a.py ---\n</file_context>\nprint(1)",
        "specialist_name": ["strategist"],
        "specialist_output": ["Plan"],
    })
    assert content.startswith("Task:\nBuild it")
    assert "Shared file context:\n<file_context>\n--- a.py ---" in content
    assert "<\\/file_context>" in content
    assert content.count("</file_context>") == 1
    assert "Context from previous steps:" in content


def test_previous_outputs_never_exceeds_max_chars_with_many_agents(monkeypatch):
    monkeypatch.setattr(_base, "MAX_PREVIOUS_CHARS", 1000)
    state = {
        "specialist_name": [f"agent_{i}" for i in range(15)],
        "specialist_output": ["z" * 500 for _ in range(15)],
    }
    text = _base._previous_outputs(state)
    assert len(text) <= 1000


def test_boundaries_and_defaults_updated():
    from core.agents import COMMUNICATIONS_BOUNDARY, MEMORY_SYSTEM_PROMPT, REVIEW_BOUNDARY

    assert boundary_for("qa_reviewer") == REVIEW_BOUNDARY
    assert boundary_for("communications") == COMMUNICATIONS_BOUNDARY
    assert apply_boundary("qa_reviewer", apply_boundary("qa_reviewer", "Review.")) == "Review." + REVIEW_BOUNDARY
    assert "Postgres full-text search" in MEMORY_SYSTEM_PROMPT
    assert "vector store" not in MEMORY_SYSTEM_PROMPT
    assert AGENT_DEFAULTS["web_researcher"]["temperature"] == 0.3


def test_run_specialist_uses_registry_override_and_env_token_cap(monkeypatch):
    captured = {}

    async def fake_run_with_tools(**kwargs):
        captured.update(kwargs)
        return "result"

    monkeypatch.setattr(_base, "run_with_tools", fake_run_with_tools)
    monkeypatch.setenv("MAX_TOKENS_CODER", "1234")
    token = set_agent_config({"model": "groq:qwen/qwen3-32b", "temperature": 0.9, "tools": '["fs__read"]'})
    try:
        asyncio.run(_base.run_specialist(
            {"user_prompt": "x"}, agent_key="coder", model="groq:openai/gpt-oss-20b",
            system_prompt="sys", temperature=0.1, max_tokens=4096,
        ))
    finally:
        reset_agent_config(token)

    assert captured["model"] == "groq:qwen/qwen3-32b"
    assert captured["temperature"] == 0.9
    assert captured["max_tokens"] == 1234
    assert captured["tool_names"] == ["fs__read"]
    assert captured["system_prompt"] == "sys"


def test_specialist_settings_handles_none_temp_and_non_list_tools():
    token = set_agent_config({"temperature": None, "tools": '{"bad": 1}'})
    try:
        settings = _base.specialist_settings(
            agent_key="coder", model="groq:x", system_prompt="sys", temperature=0.4, max_tokens=1000
        )
    finally:
        reset_agent_config(token)
    assert settings["temperature"] == 0.4
    assert settings["tool_names"] == []


def test_memory_archivist_helpers_and_query_before_insert(monkeypatch):
    import hashlib
    from contextlib import asynccontextmanager
    from core.agents import memory_archivist as mem

    assert "sql" in mem._or_query("What is the SQL API for JWT tokens?")
    assert "what" not in mem._or_query("What is the SQL API?")
    text, digest = mem._prepare_note("hi\x00there")
    assert text == "hithere"
    assert digest == hashlib.sha256(b"hithere").hexdigest()

    ops = []

    class FakeCur:
        rowcount = 1

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def execute(self, sql, params=None):
            ops.append(sql.strip().split()[0])

        async def fetchall(self):
            return []

    class FakeConn:
        def cursor(self):
            return FakeCur()

    class FakePool:
        @asynccontextmanager
        async def connection(self):
            yield FakeConn()

    mem.configure_memory(FakePool())
    try:
        res = asyncio.run(mem.run_memory_archivist({"workspace_id": "w1", "user_prompt": "SQL", "file_context": "ctx"}))
        assert res.tokens == 0
        assert "No relevant historical context" in res.artifact
        # First 3 CREATEs are schema DDL; then SELECT(search), SELECT(recent), and INSERT after read.
        assert ops.index("WITH") < ops.index("INSERT")
        copied = asyncio.run(mem.copy_memory_notes(FakeConn(), "w1", "w2"))
        assert copied == 1
    finally:
        mem.configure_memory(None)


def test_registry_snapshot_empty_enabled_and_telemetry_sanitization(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    import core.registry as registry
    import core.telemetry as telemetry

    class FakeCur:
        def __init__(self, rows):
            self._rows = rows

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def execute(self, _sql, _params=None):
            return None

        async def fetchall(self):
            return self._rows

        async def fetchone(self):
            return self._rows[0] if self._rows else None

    class FakeConn:
        def __init__(self, rows):
            self._rows = rows

        def cursor(self):
            return FakeCur(self._rows)

        async def execute(self, sql, params):
            FakeConn.last_params = params

    class FakePool:
        def __init__(self, rows):
            self._rows = rows

        @asynccontextmanager
        async def connection(self):
            yield FakeConn(self._rows)

    monkeypatch.setattr(registry, "get_mcp", lambda: SimpleNamespace(get=lambda name: object() if name == "fs__read" else None))
    registry.configure_registry(FakePool([]))
    try:
        assert asyncio.run(registry.load_enabled_agent_ids()) == []  # [] != None
        enabled, tools = asyncio.run(registry.load_registry_snapshot())
        assert enabled == [] and tools == {}
    finally:
        registry.configure_registry(None)

    registry.configure_registry(FakePool([
        {"id": "memory_archivist", "tools": '["fs__read"]'},
        {"id": "coder", "tools": '["fs__read"]'},
        {"id": "strategist", "tools": '{"not": "a list"}'},
    ]))
    try:
        enabled, tools = asyncio.run(registry.load_registry_snapshot())
        assert enabled == ["memory_archivist", "coder", "strategist"]
        assert tools == {"coder": ["fs__read"]}
    finally:
        registry.configure_registry(None)

    registry.configure_registry(FakePool([{"id": "coder", "enabled": False}]))
    try:
        cfg, disabled = asyncio.run(registry.load_agent_state("coder"))
        assert cfg is None and disabled is True
    finally:
        registry.configure_registry(None)

    telemetry.configure(FakePool([]))
    try:
        asyncio.run(telemetry.record_agent_result(
            agent_name="coder", workspace_id="w", thread_id="t", success=False,
            error="bad\x00" + ("e" * 5000), metadata={"k": "v\x00", "obj": object()},
        ))
        assert "\x00" not in FakeConn.last_params[7]
        assert len(FakeConn.last_params[7]) == 4096
        assert "\\u0000" not in FakeConn.last_params[9]
    finally:
        telemetry.configure(None)


def test_registry_error_and_unconfigured_paths(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    import core.registry as registry

    registry.configure_registry(None)
    assert registry.is_registry_configured() is False
    assert asyncio.run(registry.load_agent_config("coder")) is None
    assert asyncio.run(registry.load_agent_state("coder")) == (None, False)
    assert asyncio.run(registry.load_enabled_agent_ids()) is None
    assert asyncio.run(registry.load_all_agent_tools()) == {}
    assert asyncio.run(registry.load_registry_snapshot()) == (None, {})

    assert registry._parse_connected_tools("{bad json", SimpleNamespace(get=lambda _: object())) == []
    assert registry._parse_connected_tools("42", SimpleNamespace(get=lambda _: object())) == []

    class BoomPool:
        @asynccontextmanager
        async def connection(self):
            raise RuntimeError("db down")
            yield  # pragma: no cover

    registry.configure_registry(BoomPool())
    try:
        assert registry.is_registry_configured() is True
        assert asyncio.run(registry.load_agent_config("coder")) is None
        assert asyncio.run(registry.load_agent_state("coder")) == (None, False)
        assert asyncio.run(registry.load_enabled_agent_ids()) is None
        assert asyncio.run(registry.load_all_agent_tools()) == {}
        assert asyncio.run(registry.load_registry_snapshot()) == (None, {})
    finally:
        registry.configure_registry(None)

    class RowsPool:
        def __init__(self, rows):
            self._rows = rows

        @asynccontextmanager
        async def connection(self):
            rows = self._rows

            class Cur:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def execute(self, _sql, _params=None):
                    return None

                async def fetchone(self):
                    return rows[0] if rows else None

                async def fetchall(self):
                    return rows

            class Conn:
                def cursor(self):
                    return Cur()

            yield Conn()

    monkeypatch.setattr(registry, "get_mcp", lambda: SimpleNamespace(get=lambda n: object() if n == "s__ok" else None))
    registry.configure_registry(RowsPool([
        {"id": "coder", "system_prompt": "p", "model": "groq:x", "temperature": 0.2, "tools": '["s__ok"]', "enabled": True},
        {"id": "memory_archivist", "tools": '["s__ok"]', "enabled": True},
    ]))
    try:
        assert asyncio.run(registry.load_agent_config("coder"))["id"] == "coder"
        cfg, disabled = asyncio.run(registry.load_agent_state("coder"))
        assert cfg["id"] == "coder" and disabled is False
        assert asyncio.run(registry.load_all_agent_tools()) == {"coder": ["s__ok"]}
    finally:
        registry.configure_registry(None)

    registry.configure_registry(RowsPool([]))
    try:
        assert asyncio.run(registry.load_agent_state("missing")) == (None, False)
    finally:
        registry.configure_registry(None)


def test_telemetry_handles_tuples_and_db_errors():
    from contextlib import asynccontextmanager
    import core.telemetry as telemetry

    assert telemetry._strip_nul(("a\x00b", ["c\x00d"], 123)) == ["ab", ["cd"], 123]

    class BoomPool:
        @asynccontextmanager
        async def connection(self):
            raise RuntimeError("db write failed")
            yield  # pragma: no cover

    telemetry.configure(BoomPool())
    try:
        asyncio.run(telemetry.record_agent_result(
            agent_name="coder", workspace_id="w", thread_id="t", success=True,
        ))
    finally:
        telemetry.configure(None)


def test_memory_archivist_validation_cap_and_error_paths(monkeypatch):
    from contextlib import asynccontextmanager
    from datetime import datetime
    from core.common import AgentExecutionError
    from core.agents import memory_archivist as mem

    formatted = mem._format([
        ("file_context", datetime(2026, 1, 1), "a" * 20000),
        {"source": "file_context", "created_at": datetime(2026, 1, 2), "content": "b" * 20000},
    ])
    assert "truncated" in formatted
    assert len(formatted) <= mem.MAX_RETURNED_CHARS

    with pytest.raises(AgentExecutionError, match="workspace_id missing"):
        asyncio.run(mem.run_memory_archivist({"workspace_id": "   ", "user_prompt": "hi", "file_context": ""}))

    class BoomPool:
        @asynccontextmanager
        async def connection(self):
            raise RuntimeError("postgresql://secret@host/db")
            yield  # pragma: no cover

    mem.configure_memory(BoomPool())
    try:
        with pytest.raises(AgentExecutionError) as exc_info:
            asyncio.run(mem.run_memory_archivist({"workspace_id": "ws1", "user_prompt": "SQL", "file_context": "ctx"}))
        assert "secret" not in str(exc_info.value)
        assert "database error" in str(exc_info.value)
    finally:
        mem.configure_memory(None)


def test_base_env_and_tool_parsing_edge_cases(monkeypatch):
    monkeypatch.setenv("BAD_INT", "not-a-number")
    monkeypatch.setenv("NEG_INT", "-5")
    assert _base._env_int("BAD_INT", 42, 1, 100) == 42
    assert _base._env_int("NEG_INT", 42, 1, 100) == 1
    assert _base._cap_text("abcdef", 4) == "abcd"
    assert "truncated" in _base._cap_text("a" * 200, 50)
    monkeypatch.setenv("MAX_TOKENS_CODER", "bad")
    token = set_agent_config({"temperature": "not-a-float", "tools": "{bad json"})
    try:
        s = _base.specialist_settings(agent_key="coder", model="groq:x", system_prompt="sys", temperature=0.3, max_tokens=2048)
    finally:
        reset_agent_config(token)
    assert s["max_tokens"] == 2048
    assert s["temperature"] == 0.3
    assert s["tool_names"] == []

