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
        "file_context": "--- a.py ---\nprint(1)",
        "specialist_name": ["strategist"],
        "specialist_output": ["Plan"],
    })
    assert content.startswith("Task:\nBuild it")
    assert "Shared file context:\n--- a.py ---" in content
    assert "Context from previous steps:" in content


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
