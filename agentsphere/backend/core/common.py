# """Shared LLM plumbing. Groq is the ONLY provider.

# Set GROQ_API_KEY in .env and nothing else is required. Any stale model string
# (from the database, an old .env, or an agent row) that is not a Groq model is
# transparently routed to the default Groq model instead of another provider.
# """
# import asyncio
# import json
# import os
# import time
# from dataclasses import dataclass, field
# from types import SimpleNamespace
# from typing import Optional

# from dotenv import load_dotenv
# from langgraph.types import interrupt
# from openai import OpenAI

# from core.mcp_client import get_mcp

# load_dotenv()

# GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
# _LLM_TIMEOUT_SECONDS = float(os.getenv("LLM_REQUEST_TIMEOUT", "120"))
# # Free-tier Groq rate-limits (HTTP 429) are common when agents run in parallel;
# # the OpenAI SDK retries those with backoff, so allow a few retries.
# _LLM_MAX_RETRIES = int(os.getenv("LLM_MAX_RETRIES", "4"))

# # Kept for backwards compatibility with code that imports these names.
# PROVIDERS: dict[str, dict] = {
#     "groq": {"base_url": GROQ_BASE_URL, "key_env": "GROQ_API_KEY", "key_required": True},
# }
# DEFAULT_PROVIDER = "groq"

# # Non-reasoning Llama models by default: reasoning models (openai/gpt-oss-*)
# # spend max_tokens on thinking. Check https://console.groq.com/docs/models
# # if a model id is rejected, and override in .env.
# _FALLBACK_FAST = "groq:llama-3.1-8b-instant"
# _FALLBACK_STRONG = "groq:llama-3.3-70b-versatile"

# # Bare (un-prefixed) ids we accept as Groq models.
# _GROQ_ID_PREFIXES = (
#     "llama-", "openai/gpt-oss", "meta-llama/llama-4", "qwen/qwen3",
#     "moonshotai/", "groq/compound", "compound",
# )


# def _is_groq_id(model_id: str) -> bool:
#     return model_id.lower().startswith(_GROQ_ID_PREFIXES)


# def _normalize(value: str) -> Optional[str]:
#     """Return 'groq:<id>' if value is a Groq model, else None."""
#     value = (value or "").strip()
#     head, sep, rest = value.partition(":")
#     if sep and head.lower() == "groq" and rest.strip():
#         return f"groq:{rest.strip()}"
#     if value and _is_groq_id(value):
#         return f"groq:{value}"
#     return None


# def _groq_default(env_name: str, fallback: str) -> str:
#     value = (os.getenv(env_name) or "").strip()
#     if not value:
#         return fallback
#     normalized = _normalize(value)
#     if normalized:
#         return normalized
#     print(f"Warning: {env_name}={value!r} is not a Groq model; using {fallback}.")
#     return fallback


# DEFAULT_FAST_MODEL = _groq_default("DEFAULT_FAST_MODEL", _FALLBACK_FAST)
# DEFAULT_STRONG_MODEL = _groq_default("DEFAULT_STRONG_MODEL", _FALLBACK_STRONG)

# _warned: set[str] = set()


# def resolve_model(model: Optional[str]) -> tuple[str, str]:
#     """Turn a stored model string into ("groq", groq_model_id).

#     Non-Groq strings are coerced to DEFAULT_FAST_MODEL (with a one-time warning).
#     """
#     raw = (model or "").strip() or DEFAULT_FAST_MODEL
#     normalized = _normalize(raw)
#     if normalized:
#         return "groq", normalized.partition(":")[2]

#     if raw not in _warned:
#         _warned.add(raw)
#         print(f"Warning: model {raw!r} is not a Groq model; using {DEFAULT_FAST_MODEL}.")
#     return "groq", DEFAULT_FAST_MODEL.partition(":")[2]


# @dataclass
# class AgentResult:
#     """Standard return payload for every agent call in the graph."""

#     artifact: str
#     tokens: int
#     latency_ms: int
#     truncated: bool = False
#     tool_calls: list = field(default_factory=list)


# class AgentExecutionError(Exception):
#     """Raised whenever an LLM call fails or is misconfigured.

#     Carries the originating node name so main.py's websocket handler can
#     report the error against the node that actually failed.
#     """

#     def __init__(self, message: str, node_name: Optional[str] = None):
#         super().__init__(message)
#         self.node_name = node_name


# _groq_client: Optional[OpenAI] = None


# def _get_groq_client() -> OpenAI:
#     global _groq_client
#     if _groq_client is None:
#         api_key = os.getenv("GROQ_API_KEY")
#         if not api_key:
#             raise AgentExecutionError(
#                 "GROQ_API_KEY is not set. Add it to .env "
#                 "(create one at https://console.groq.com/keys)."
#             )
#         _groq_client = OpenAI(
#             api_key=api_key,
#             base_url=GROQ_BASE_URL,
#             timeout=_LLM_TIMEOUT_SECONDS,
#             max_retries=_LLM_MAX_RETRIES,
#         )
#     return _groq_client


# class _Completions:
#     """Mimics `client.chat.completions`; every call goes to Groq."""

#     def create(self, **kwargs):
#         _, model_id = resolve_model(kwargs.pop("model", None))
#         return _get_groq_client().chat.completions.create(model=model_id, **kwargs)


# class LLMClient:
#     """Drop-in client exposing `.chat.completions.create(...)`."""

#     def __init__(self) -> None:
#         self.chat = SimpleNamespace(completions=_Completions())


# _client = LLMClient()


# def get_client() -> LLMClient:
#     """Single shared client, reused across all agents."""
#     return _client


# def require_token() -> str:
#     """Early sanity check used by the orchestrator and specialists."""
#     key = os.getenv("GROQ_API_KEY")
#     if not key:
#         raise AgentExecutionError(
#             "GROQ_API_KEY is not set. Add it to .env (https://console.groq.com/keys)."
#         )
#     return key


# # ---------------------------------------------------------------------------
# # Tool-calling support
# # ---------------------------------------------------------------------------
# MAX_TOOL_STEPS = int(os.getenv("MAX_TOOL_STEPS", "5"))     # model round-trips that may use tools
# MAX_TOOL_CALLS = int(os.getenv("MAX_TOOL_CALLS", "8"))     # total tool calls per agent run
# # Lower temperature while tools are on: when an approval pauses the graph, the
# # node is re-run on resume, and a calmer model is far more likely to propose
# # the same action the reviewer already approved.
# TOOL_TEMPERATURE_CAP = float(os.getenv("TOOL_TEMPERATURE_CAP", "0.2"))


# def _parse_args(raw) -> dict:
#     if isinstance(raw, dict):
#         return raw
#     if isinstance(raw, str) and raw.strip():
#         try:
#             parsed = json.loads(raw)
#             return parsed if isinstance(parsed, dict) else {}
#         except json.JSONDecodeError:
#             return {}
#     return {}


# async def run_with_tools(*, system_prompt, user_content, model, temperature,
#                          max_tokens, tool_names) -> AgentResult:
#     """Chat loop: model -> tool calls -> MCP -> model ... until a final answer.

#     With no tools assigned it behaves like a single completion, so every
#     specialist can use it safely.
#     """
#     require_token()
#     mcp = get_mcp()
#     allowed = set(tool_names or [])
#     specs = mcp.openai_specs(list(allowed))
#     messages = [
#         {"role": "system", "content": system_prompt},
#         {"role": "user", "content": user_content},
#     ]
#     tool_log: list[dict] = []
#     tokens = 0
#     total_calls = 0
#     start = time.perf_counter()
#     msg = None
#     choice = None
#     words_fallback = len(system_prompt.split()) + len(user_content.split())

#     for step in range(MAX_TOOL_STEPS + 1):
#         use_tools = bool(specs) and step < MAX_TOOL_STEPS
#         kwargs = dict(
#             model=model,
#             messages=messages,
#             max_tokens=max_tokens,
#             temperature=min(temperature, TOOL_TEMPERATURE_CAP) if specs else temperature,
#         )
#         if use_tools:
#             kwargs.update(tools=specs, tool_choice="auto")
#         try:
#             completion = await asyncio.to_thread(
#                 lambda: get_client().chat.completions.create(**kwargs)
#             )
#         except Exception as exc:
#             # If the API rejects the `tools` parameter, fall back to a plain answer.
#             if use_tools and step == 0 and "tool" in str(exc).lower():
#                 tool_log.append({"tool": "-", "arguments": {}, "status": "tools_unsupported",
#                                  "ms": 0, "detail": str(exc)[:200]})
#                 specs = []
#                 kwargs.pop("tools", None)
#                 kwargs.pop("tool_choice", None)
#                 kwargs["temperature"] = temperature
#                 try:
#                     completion = await asyncio.to_thread(
#                         lambda: get_client().chat.completions.create(**kwargs)
#                     )
#                 except Exception as exc2:
#                     raise AgentExecutionError(str(exc2)) from exc2
#             else:
#                 raise AgentExecutionError(str(exc)) from exc

#         usage = getattr(completion, "usage", None)
#         tokens += getattr(usage, "total_tokens", 0) or 0
#         choice = completion.choices[0]
#         msg = choice.message
#         calls = getattr(msg, "tool_calls", None) or []

#         # Final answer, or the last allowed round-trip: stop here.
#         if not calls or step >= MAX_TOOL_STEPS:
#             break

#         parsed = [(tc.id, tc.function.name, _parse_args(tc.function.arguments)) for tc in calls]

#         messages.append({
#             "role": "assistant",
#             "content": msg.content or "",
#             "tool_calls": [
#                 {"id": i, "type": "function",
#                  "function": {"name": n, "arguments": json.dumps(a)}}
#                 for i, n, a in parsed
#             ],
#         })

#         for call_id, name, args in parsed:
#             t0 = time.perf_counter()
#             tool = mcp.get(name)
#             status = "ok"
#             if total_calls >= MAX_TOOL_CALLS:
#                 result, status = (
#                     "ERROR: tool call limit reached for this run. "
#                     "Answer using the information you already have.", "error")
#             elif tool is None or name not in allowed:
#                 result, status = "ERROR: tool not available to this agent.", "error"
#             else:
#                 total_calls += 1
#                 approved = True
#                 if not tool.read_only:
#                     # Pauses the graph; main.py resumes it with Command(resume=...)
#                     decision = interrupt(
#                         {"type": "tool_approval", "tool": name, "arguments": args}
#                     )
#                     approved = isinstance(decision, dict) and decision.get("approved") is True
#                 if not approved:
#                     result, status = "DENIED by human reviewer. Do not retry.", "denied"
#                 else:
#                     try:
#                         result = await mcp.call(name, args)
#                     except asyncio.TimeoutError:
#                         result, status = "ERROR: tool call timed out.", "error"
#                     except Exception as exc:
#                         result, status = f"ERROR: {exc}", "error"
#             if status == "ok" and result.startswith("ERROR:"):
#                 status = "error"          # the MCP server itself reported an error
#             tool_log.append({
#                 "tool": name, "arguments": args, "status": status,
#                 "read_only": bool(tool.read_only) if tool else None,
#                 "ms": int((time.perf_counter() - t0) * 1000),
#             })
#             messages.append({"role": "tool", "tool_call_id": call_id, "content": result})

#     artifact = (msg.content if msg else "") or ""
#     if not artifact.strip():
#         artifact = "[no final answer produced - tool step limit reached]" if tool_log else ""

#     return AgentResult(
#         artifact=artifact,
#         tokens=tokens or words_fallback,
#         latency_ms=int((time.perf_counter() - start) * 1000),
#         truncated=bool(choice and getattr(choice, "finish_reason", None) == "length"),
#         tool_calls=tool_log,
#     )

"""Shared LLM plumbing. Groq is the ONLY provider.

Set GROQ_API_KEY in .env and nothing else is required. Any stale model string
(from the database, an old .env, or an agent row) that is not a Groq model is
transparently routed to the default Groq model instead of another provider.
"""
import asyncio
import json
import os
import time
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Optional

from dotenv import load_dotenv
from langgraph.types import interrupt
from openai import OpenAI

from core.mcp_client import get_mcp

load_dotenv()

GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
_LLM_TIMEOUT_SECONDS = float(os.getenv("LLM_REQUEST_TIMEOUT", "120"))
# Free-tier Groq rate-limits (HTTP 429) are common when agents run in parallel;
# the OpenAI SDK retries those with backoff, so allow a few retries.
_LLM_MAX_RETRIES = int(os.getenv("LLM_MAX_RETRIES", "4"))

# Kept for backwards compatibility with code that imports these names.
PROVIDERS: dict[str, dict] = {
    "groq": {"base_url": GROQ_BASE_URL, "key_env": "GROQ_API_KEY", "key_required": True},
}
DEFAULT_PROVIDER = "groq"

# gpt-oss models are reasoning models, so they are called with a LOW reasoning
# effort (GROQ_REASONING_EFFORT) to keep thinking from eating max_tokens.
# If a model id is not available to your key, the client asks Groq which
# models you can use and switches automatically (see _Completions.create).
# Full list: https://console.groq.com/docs/models
_FALLBACK_FAST = "groq:openai/gpt-oss-20b"
_FALLBACK_STRONG = "groq:openai/gpt-oss-120b"

# Bare (un-prefixed) ids we accept as Groq models.
_GROQ_ID_PREFIXES = (
    "llama-", "openai/gpt-oss", "meta-llama/llama-4", "qwen/qwen3",
    "moonshotai/", "groq/compound", "compound",
)


def _is_groq_id(model_id: str) -> bool:
    return model_id.lower().startswith(_GROQ_ID_PREFIXES)


def _normalize(value: str) -> Optional[str]:
    """Return 'groq:<id>' if value is a Groq model, else None."""
    value = (value or "").strip()
    head, sep, rest = value.partition(":")
    if sep and head.lower() == "groq" and rest.strip():
        return f"groq:{rest.strip()}"
    if value and _is_groq_id(value):
        return f"groq:{value}"
    return None


def _groq_default(env_name: str, fallback: str) -> str:
    value = (os.getenv(env_name) or "").strip()
    if not value:
        return fallback
    normalized = _normalize(value)
    if normalized:
        return normalized
    print(f"Warning: {env_name}={value!r} is not a Groq model; using {fallback}.")
    return fallback


DEFAULT_FAST_MODEL = _groq_default("DEFAULT_FAST_MODEL", _FALLBACK_FAST)
DEFAULT_STRONG_MODEL = _groq_default("DEFAULT_STRONG_MODEL", _FALLBACK_STRONG)

_warned: set[str] = set()


def resolve_model(model: Optional[str]) -> tuple[str, str]:
    """Turn a stored model string into ("groq", groq_model_id).

    Non-Groq strings are coerced to DEFAULT_FAST_MODEL (with a one-time warning).
    """
    # GROQ_MODEL_OVERRIDE forces ONE model for every agent and the orchestrator,
    # ignoring whatever is stored in the database or in the agent files.
    forced = _normalize(os.getenv("GROQ_MODEL_OVERRIDE") or "")
    if forced:
        return "groq", forced.partition(":")[2]

    raw = (model or "").strip() or DEFAULT_FAST_MODEL
    normalized = _normalize(raw)
    if normalized:
        return "groq", normalized.partition(":")[2]

    if raw not in _warned:
        _warned.add(raw)
        print(f"Warning: model {raw!r} is not a Groq model; using {DEFAULT_FAST_MODEL}.")
    return "groq", DEFAULT_FAST_MODEL.partition(":")[2]


@dataclass
class AgentResult:
    """Standard return payload for every agent call in the graph."""

    artifact: str
    tokens: int
    latency_ms: int
    truncated: bool = False
    tool_calls: list = field(default_factory=list)


class AgentExecutionError(Exception):
    """Raised whenever an LLM call fails or is misconfigured.

    Carries the originating node name so main.py's websocket handler can
    report the error against the node that actually failed.
    """

    def __init__(self, message: str, node_name: Optional[str] = None):
        super().__init__(message)
        self.node_name = node_name


_groq_client: Optional[OpenAI] = None


def _get_groq_client() -> OpenAI:
    global _groq_client
    if _groq_client is None:
        api_key = os.getenv("GROQ_API_KEY")
        if not api_key:
            raise AgentExecutionError(
                "GROQ_API_KEY is not set. Add it to .env "
                "(create one at https://console.groq.com/keys)."
            )
        _groq_client = OpenAI(
            api_key=api_key,
            base_url=GROQ_BASE_URL,
            timeout=_LLM_TIMEOUT_SECONDS,
            max_retries=_LLM_MAX_RETRIES,
        )
    return _groq_client


_PREFERRED_MODELS = (
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile",
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "qwen/qwen3-32b",
)
_NOT_CHAT = ("whisper", "guard", "tts", "orpheus", "embed", "playai")
_available_models: Optional[list[str]] = None
_substitutes: dict[str, str] = {}


def _is_model_missing(exc: Exception) -> bool:
    text = str(exc).lower()
    return (
        getattr(exc, "status_code", None) == 404
        or "model_not_found" in text
        or ("model" in text and "does not exist" in text)
    )


def _pick_available(missing: str) -> Optional[str]:
    """Ask Groq which models this key can use and choose the best chat model."""
    global _available_models
    if _available_models is None:
        _available_models = [m.id for m in _get_groq_client().models.list().data]
    usable = [m for m in _available_models if not any(x in m.lower() for x in _NOT_CHAT)]
    for preferred in _PREFERRED_MODELS:
        if preferred in usable and preferred != missing:
            return preferred
    others = [m for m in usable if m != missing]
    return others[0] if others else None


def _call(model_id: str, kwargs: dict):
    kwargs = dict(kwargs)
    if model_id.startswith("openai/gpt-oss"):
        extra = dict(kwargs.get("extra_body") or {})
        extra.setdefault("reasoning_effort", os.getenv("GROQ_REASONING_EFFORT", "low"))
        kwargs["extra_body"] = extra
    return _get_groq_client().chat.completions.create(model=model_id, **kwargs)


class _Completions:
    """Mimics `client.chat.completions`; every call goes to Groq."""

    def create(self, **kwargs):
        _, model_id = resolve_model(kwargs.pop("model", None))
        model_id = _substitutes.get(model_id, model_id)
        try:
            return _call(model_id, kwargs)
        except Exception as exc:
            if not _is_model_missing(exc):
                raise
            alt = _pick_available(model_id)
            if not alt:
                raise
            _substitutes[model_id] = alt
            print(f"Warning: Groq model {model_id!r} is unavailable to this key; "
                  f"using {alt!r}. Set DEFAULT_*_MODEL in .env to silence this.")
            return _call(alt, kwargs)


class LLMClient:
    """Drop-in client exposing `.chat.completions.create(...)`."""

    def __init__(self) -> None:
        self.chat = SimpleNamespace(completions=_Completions())


_client = LLMClient()


def get_client() -> LLMClient:
    """Single shared client, reused across all agents."""
    return _client


def require_token() -> str:
    """Early sanity check used by the orchestrator and specialists."""
    key = os.getenv("GROQ_API_KEY")
    if not key:
        raise AgentExecutionError(
            "GROQ_API_KEY is not set. Add it to .env (https://console.groq.com/keys)."
        )
    return key


# ---------------------------------------------------------------------------
# Tool-calling support
# ---------------------------------------------------------------------------
MAX_TOOL_STEPS = int(os.getenv("MAX_TOOL_STEPS", "5"))     # model round-trips that may use tools
MAX_TOOL_CALLS = int(os.getenv("MAX_TOOL_CALLS", "8"))     # total tool calls per agent run
# Lower temperature while tools are on: when an approval pauses the graph, the
# node is re-run on resume, and a calmer model is far more likely to propose
# the same action the reviewer already approved.
TOOL_TEMPERATURE_CAP = float(os.getenv("TOOL_TEMPERATURE_CAP", "0.2"))


def _parse_args(raw) -> dict:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


async def run_with_tools(*, system_prompt, user_content, model, temperature,
                         max_tokens, tool_names) -> AgentResult:
    """Chat loop: model -> tool calls -> MCP -> model ... until a final answer.

    With no tools assigned it behaves like a single completion, so every
    specialist can use it safely.
    """
    require_token()
    mcp = get_mcp()
    allowed = set(tool_names or [])
    specs = mcp.openai_specs(list(allowed))
    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_content},
    ]
    tool_log: list[dict] = []
    tokens = 0
    total_calls = 0
    start = time.perf_counter()
    msg = None
    choice = None
    words_fallback = len(system_prompt.split()) + len(user_content.split())

    for step in range(MAX_TOOL_STEPS + 1):
        use_tools = bool(specs) and step < MAX_TOOL_STEPS
        kwargs = dict(
            model=model,
            messages=messages,
            max_tokens=max_tokens,
            temperature=min(temperature, TOOL_TEMPERATURE_CAP) if specs else temperature,
        )
        if use_tools:
            kwargs.update(tools=specs, tool_choice="auto")
        try:
            completion = await asyncio.to_thread(
                lambda: get_client().chat.completions.create(**kwargs)
            )
        except Exception as exc:
            # If the API rejects the `tools` parameter, fall back to a plain answer.
            if use_tools and step == 0 and "tool" in str(exc).lower():
                tool_log.append({"tool": "-", "arguments": {}, "status": "tools_unsupported",
                                 "ms": 0, "detail": str(exc)[:200]})
                specs = []
                kwargs.pop("tools", None)
                kwargs.pop("tool_choice", None)
                kwargs["temperature"] = temperature
                try:
                    completion = await asyncio.to_thread(
                        lambda: get_client().chat.completions.create(**kwargs)
                    )
                except Exception as exc2:
                    raise AgentExecutionError(str(exc2)) from exc2
            else:
                raise AgentExecutionError(str(exc)) from exc

        usage = getattr(completion, "usage", None)
        tokens += getattr(usage, "total_tokens", 0) or 0
        choice = completion.choices[0]
        msg = choice.message
        calls = getattr(msg, "tool_calls", None) or []

        # Final answer, or the last allowed round-trip: stop here.
        if not calls or step >= MAX_TOOL_STEPS:
            break

        parsed = [(tc.id, tc.function.name, _parse_args(tc.function.arguments)) for tc in calls]

        messages.append({
            "role": "assistant",
            "content": msg.content or "",
            "tool_calls": [
                {"id": i, "type": "function",
                 "function": {"name": n, "arguments": json.dumps(a)}}
                for i, n, a in parsed
            ],
        })

        for call_id, name, args in parsed:
            t0 = time.perf_counter()
            tool = mcp.get(name)
            status = "ok"
            if total_calls >= MAX_TOOL_CALLS:
                result, status = (
                    "ERROR: tool call limit reached for this run. "
                    "Answer using the information you already have.", "error")
            elif tool is None or name not in allowed:
                result, status = "ERROR: tool not available to this agent.", "error"
            else:
                total_calls += 1
                approved = True
                if not tool.read_only:
                    # Pauses the graph; main.py resumes it with Command(resume=...)
                    decision = interrupt(
                        {"type": "tool_approval", "tool": name, "arguments": args}
                    )
                    approved = isinstance(decision, dict) and decision.get("approved") is True
                if not approved:
                    result, status = "DENIED by human reviewer. Do not retry.", "denied"
                else:
                    try:
                        result = await mcp.call(name, args)
                    except asyncio.TimeoutError:
                        result, status = "ERROR: tool call timed out.", "error"
                    except Exception as exc:
                        result, status = f"ERROR: {exc}", "error"
            if status == "ok" and result.startswith("ERROR:"):
                status = "error"          # the MCP server itself reported an error
            tool_log.append({
                "tool": name, "arguments": args, "status": status,
                "read_only": bool(tool.read_only) if tool else None,
                "ms": int((time.perf_counter() - t0) * 1000),
            })
            messages.append({"role": "tool", "tool_call_id": call_id, "content": result})

    artifact = (msg.content if msg else "") or ""
    if not artifact.strip():
        artifact = "[no final answer produced - tool step limit reached]" if tool_log else ""

    return AgentResult(
        artifact=artifact,
        tokens=tokens or words_fallback,
        latency_ms=int((time.perf_counter() - start) * 1000),
        truncated=bool(choice and getattr(choice, "finish_reason", None) == "length"),
        tool_calls=tool_log,
    )