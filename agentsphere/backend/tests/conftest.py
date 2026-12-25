"""Shared test setup. Tests run without a database and without real model keys:
every Groq and Gemini call goes to a scripted FakeProvider."""
import inspect
import os
import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import dotenv

# Prevent any developer .env file from leaking into tests.
dotenv.load_dotenv = lambda *args, **kwargs: False

# Keys only have to be present; no request ever leaves the process.
os.environ["GROQ_API_KEY"] = "test-groq-key"
os.environ["GEMINI_API_KEY"] = "test-gemini-key"
for _name in (
    "MODEL_OVERRIDE", "GROQ_MODEL_OVERRIDE", "GOOGLE_API_KEY", "DEFAULT_FAST_MODEL",
    "DEFAULT_STRONG_MODEL", "ORCHESTRATOR_MODEL", "SEARCH_MODEL", "LLM_FALLBACK_MODELS",
    "GROQ_FAST_MODEL", "GROQ_STRONG_MODEL", "GEMINI_FAST_MODEL", "GEMINI_STRONG_MODEL",
    "GROQ_BASE_URL", "GEMINI_THINKING", "RESEARCH_BREADTH", "RESEARCH_DEPTH",
    "LLM_FALLBACK", "LLM_IDLE_TIMEOUT", "LLM_FIRST_TOKEN_TIMEOUT", "LLM_REQUEST_TIMEOUT",
    "MAX_TOKENS_CODER", "MCP_ALLOW_PRIVATE_HTTP", "MCP_ALLOW_INSECURE_HTTP",
    "MCP_ALLOWED_ENV_VARS", "GRAPH_RECURSION_LIMIT", "ALLOWED_ORIGINS",
    "AWS_S3_BUCKET", "AWS_S3_PREFIX",
):
    os.environ.pop(_name, None)
for _name in [k for k in os.environ if k.startswith("MAX_TOKENS_")]:
    os.environ.pop(_name, None)
# Fail fast instead of waiting on real backoff in retry tests.
os.environ.setdefault("LLM_MAX_RETRIES", "1")

from core import llm  # noqa: E402
from core.llm.types import ChatResult, Grounding, ModelRef, Usage  # noqa: E402


def _chunks(text: str, size: int = 7):
    for i in range(0, len(text), size):
        yield text[i:i + size]


class FakeProvider:
    """Stand-in for GroqProvider / GeminiProvider.

    `script(model_id, req)` returns the reply: a string, a ChatResult, an
    exception to raise, or an awaitable of one of those. Text is streamed
    to on_delta in small chunks like a real provider would.
    """

    def __init__(self, name: str, script=None, models=None):
        self.name = name
        self.script = script
        self.calls = []                 # (model_id, ChatRequest)
        self.models = list(models or [])

    async def stream(self, model_id, req, on_delta, heartbeat):
        self.calls.append((model_id, req))
        heartbeat()
        out = self.script(model_id, req) if self.script else "ok"
        if inspect.isawaitable(out):
            out = await out
        if isinstance(out, BaseException):
            raise out
        if isinstance(out, ChatResult):
            result = out
        else:
            result = ChatResult(text=str(out), model=ModelRef(self.name, model_id),
                                usage=Usage(prompt_tokens=8, completion_tokens=4), finish_reason="stop")
        for piece in _chunks(result.text or ""):
            await on_delta(piece)
            heartbeat()
        return result

    async def list_models(self):
        return list(self.models)


def grounded(text: str, sources, supports=(), queries=(), model="gemini-flash-latest"):
    """A ChatResult carrying Google-style grounding metadata."""
    return ChatResult(
        text=text, model=ModelRef("gemini", model), usage=Usage(total_tokens=20), finish_reason="stop",
        grounding=Grounding(queries=list(queries), sources=list(sources), supports=list(supports)),
    )


@pytest.fixture(autouse=True)
def fake_providers():
    """Every test starts with fresh fake providers for both Groq and Gemini."""
    llm.reset()
    groq, gemini = FakeProvider("groq"), FakeProvider("gemini")
    llm.set_provider("groq", groq)
    llm.set_provider("gemini", gemini)
    yield {"groq": groq, "gemini": gemini}
    llm.reset()


def _split(req):
    messages = req.messages
    system = next((m["content"] for m in messages if m.get("role") == "system"), "")
    user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
    return system, user


@pytest.fixture
def fake_llm(fake_providers):
    """Route every model call, on either provider, to one responder.

    Usage: calls = fake_llm(lambda system_prompt, user_content: "reply text")
    Returns the list of (model_id, system_prompt) calls made.
    """
    calls = []

    def install(responder):
        def script(model_id, req):
            system, user = _split(req)
            calls.append((model_id, system))
            return responder(system, user)

        for provider in fake_providers.values():
            provider.script = script
        return calls

    return install
