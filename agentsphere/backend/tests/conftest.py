"""Shared test setup. Tests run without a database or a real Groq key."""
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# require_token() only checks that a key is present; no request is ever sent.
os.environ.setdefault("GROQ_API_KEY", "test-key")
os.environ.pop("GROQ_MODEL_OVERRIDE", None)


def fake_completion(content: str, tokens: int = 10):
    """Minimal stand-in for an OpenAI chat.completions response."""
    message = SimpleNamespace(content=content, tool_calls=None)
    choice = SimpleNamespace(message=message, finish_reason="stop")
    return SimpleNamespace(choices=[choice], usage=SimpleNamespace(total_tokens=tokens))


@pytest.fixture
def fake_llm(monkeypatch):
    """Route every LLM call to a scripted responder.

    Usage: fake_llm(lambda system_prompt, user_content: "reply text")
    Returns the list of (model_id, system_prompt) calls made.
    """
    import core.common as common

    calls = []

    def install(responder):
        def _fake_call(model_id, kwargs):
            messages = kwargs["messages"]
            system = messages[0]["content"]
            user = messages[-1]["content"]
            calls.append((model_id, system))
            return fake_completion(responder(system, user))

        monkeypatch.setattr(common, "_call", _fake_call)
        return calls

    return install
