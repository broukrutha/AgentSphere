"""Shared agent plumbing on top of core.llm: results, errors and the
streamed MCP tool loop that every specialist runs through.

Providers are Groq and Gemini (see core/llm). Set GROQ_API_KEY,
GEMINI_API_KEY or both; with both, a failing model falls over to the other
provider automatically.
"""
import asyncio
import hashlib
import json
import logging
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from dotenv import load_dotenv
from langgraph.func import task
from langgraph.types import interrupt

from core import events
from core.llm import (
    ChatRequest,
    LLMError,
    chat,
    configured_providers,
    default_fast,
    default_strong,
    gemini_strong,
    normalize_model,
    resolve,
)
from core.llm.types import ChatResult, ModelRef, ToolCall, Usage
from core.mcp_client import get_mcp

load_dotenv()
logger = logging.getLogger(__name__)

# Model ids as strings, for registry defaults and agent constants.
DEFAULT_FAST_MODEL = str(default_fast())
DEFAULT_STRONG_MODEL = str(default_strong())
DEFAULT_GEMINI_MODEL = str(gemini_strong())


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw)
    except ValueError:
        logger.warning("Invalid int for %s=%r; using %s", name, raw, default)
        return default
    return min(max(val, minimum), maximum)


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
    except ValueError:
        logger.warning("Invalid float for %s=%r; using %s", name, raw, default)
        return default
    return min(max(val, minimum), maximum)


MAX_FILE_CONTEXT_CHARS = _env_int("MAX_FILE_CONTEXT_CHARS", 300_000, 1000, 2_000_000)
MAX_USER_PROMPT_CHARS = _env_int("MAX_USER_PROMPT_CHARS", 50_000, 500, 500_000)

__all__ = [
    "AgentResult", "AgentExecutionError", "DEFAULT_FAST_MODEL", "DEFAULT_STRONG_MODEL",
    "DEFAULT_GEMINI_MODEL", "MAX_FILE_CONTEXT_CHARS", "MAX_USER_PROMPT_CHARS",
    "normalize_model", "require_llm", "require_token", "resolve_model",
    "run_with_tools",
]


def resolve_model(model: Optional[str]) -> tuple[str, str]:
    """(provider, model_id) for a stored model string, honouring MODEL_OVERRIDE."""
    ref = resolve(model)
    return ref.provider, ref.id


@dataclass
class AgentResult:
    """Standard return payload for every agent call in the graph."""

    artifact: str
    tokens: int
    latency_ms: int
    truncated: bool = False
    tool_calls: list = field(default_factory=list)
    model: str = ""
    sources: list = field(default_factory=list)


class AgentExecutionError(Exception):
    """Raised whenever an LLM call fails or is misconfigured.

    Carries the originating node name so main.py's websocket handler can
    report the error against the node that actually failed.
    """

    def __init__(
        self,
        message: str,
        node_name: Optional[str] = None,
        *,
        tokens: int = 0,
        tool_calls: Optional[list] = None,
    ):
        super().__init__(message)
        self.node_name = node_name
        self.tokens = tokens
        self.tool_calls = list(tool_calls) if tool_calls else []


def require_llm() -> list[str]:
    """Fail fast, with a helpful message, when no provider key is set."""
    providers = configured_providers()
    if not providers:
        raise AgentExecutionError(
            "No LLM key is configured. Add GROQ_API_KEY (https://console.groq.com/keys) "
            "and/or GEMINI_API_KEY (https://aistudio.google.com/apikey) to backend/.env.",
            node_name=events.current_node(),
        )
    return providers


require_token = require_llm  # older name


# ---------------------------------------------------------------------------
# Tool-calling loop
# ---------------------------------------------------------------------------
MAX_TOOL_STEPS = _env_int("MAX_TOOL_STEPS", 5, 0, 50)        # model round-trips that may use tools
MAX_TOOL_CALLS = _env_int("MAX_TOOL_CALLS", 8, 0, 100)       # total tool calls per agent run
# Lower temperature while tools are on: keeps tool proposals deterministic even
# before checkpoint replay locks each round's output in place.
TOOL_TEMPERATURE_CAP = _env_float("TOOL_TEMPERATURE_CAP", 0.2, 0.0, 2.0)

_SENSITIVE_KEY_RE = re.compile(r"(token|secret|password|api_?key|authorization)", re.IGNORECASE)
_MAX_LOG_ARGS_CHARS = 2000


def _parse_args(raw) -> tuple[Optional[dict], Optional[str]]:
    if isinstance(raw, dict):
        return raw, None
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return {}, None
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            return None, f"invalid JSON arguments: {exc.msg}"
        if not isinstance(parsed, dict):
            return None, "tool arguments must be a JSON object"
        return parsed, None
    return None, f"invalid argument type: {type(raw).__name__}"


def _redact_value(value: Any, *, key: str = "", depth: int = 0) -> Any:
    if key and _SENSITIVE_KEY_RE.search(key):
        return "[REDACTED]"
    if depth >= 4:
        return "[...]"
    if isinstance(value, dict):
        out = {}
        for i, (k, v) in enumerate(value.items()):
            if i >= 30:
                out["_truncated_keys"] = len(value) - 30
                break
            ks = str(k)
            out[ks] = _redact_value(v, key=ks, depth=depth + 1)
        return out
    if isinstance(value, list):
        items = [_redact_value(v, depth=depth + 1) for v in value[:30]]
        if len(value) > 30:
            items.append(f"...+{len(value) - 30} items")
        return items
    if isinstance(value, str) and len(value) > 500:
        return value[:500] + "..."
    return value


def _sanitize_log_args(args: Any) -> Any:
    cleaned = _redact_value(args)
    try:
        serialized = json.dumps(cleaned, default=str)
    except Exception:
        return {"_unserializable": True}
    if len(serialized) > _MAX_LOG_ARGS_CHARS:
        return {"_truncated": serialized[:_MAX_LOG_ARGS_CHARS] + "..."}
    return cleaned


def _safe_json_dumps(value: Any) -> str:
    try:
        return json.dumps(value, default=str)
    except Exception:
        return "{}"


def _server_version(mcp, server_name: str) -> int:
    fn = getattr(mcp, "server_version", None)
    if callable(fn) and server_name:
        try:
            return int(fn(server_name))
        except Exception:
            return 0
    return 0


def _tool_fingerprint(name: str, args: dict, server_version: int) -> str:
    payload = json.dumps(
        {"tool": name, "args": args, "server_version": server_version},
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _approx_tokens(*texts: str) -> int:
    return sum(len((t or "").split()) for t in texts)


def _messages_text(messages: list[dict]) -> list[str]:
    parts: list[str] = []
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, str) and content:
            parts.append(content)
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function") or {}
            if fn.get("arguments"):
                parts.append(str(fn["arguments"]))
    return parts


def _serialize_raw_parts(parts: Any) -> Any:
    if not parts:
        return None
    out = []
    for part in parts:
        if hasattr(part, "model_dump"):
            out.append({"__pydantic_part__": part.model_dump(mode="json", exclude_none=True)})
        elif isinstance(part, (str, int, float, bool, list, dict)) or part is None:
            out.append(part)
        else:
            return None
    return out


def _restore_raw_parts(parts: Any) -> Any:
    if not parts:
        return None
    restored = []
    Part = None
    for item in parts:
        if isinstance(item, dict) and "__pydantic_part__" in item:
            if Part is None:
                from google.genai import types
                Part = types.Part
            restored.append(Part.model_validate(item["__pydantic_part__"]))
        else:
            restored.append(item)
    return restored


def _serialize_chat_result(result: ChatResult) -> dict:
    return {
        "text": result.text or "",
        "provider": result.model.provider,
        "model_id": result.model.id,
        "prompt_tokens": result.usage.prompt_tokens,
        "completion_tokens": result.usage.completion_tokens,
        "total_tokens": result.usage.total_tokens,
        "finish_reason": result.finish_reason,
        "tool_calls": [
            {
                "id": tc.id,
                "name": tc.name,
                "arguments": tc.arguments,
                "parse_error": getattr(tc, "parse_error", None),
            }
            for tc in (result.tool_calls or [])
        ],
        "raw_parts": _serialize_raw_parts(result.raw_parts),
    }


def _deserialize_chat_result(data: dict) -> ChatResult:
    calls: list[ToolCall] = []
    for item in data.get("tool_calls") or []:
        tc = ToolCall(id=item["id"], name=item["name"], arguments=item.get("arguments") or {})
        parse_error = item.get("parse_error")
        if parse_error is not None and hasattr(tc, "parse_error"):
            tc.parse_error = parse_error
        elif parse_error is not None:
            object.__setattr__(tc, "parse_error", parse_error)
        calls.append(tc)
    return ChatResult(
        text=data.get("text") or "",
        model=ModelRef(data["provider"], data["model_id"]),
        usage=Usage(
            prompt_tokens=data.get("prompt_tokens", 0),
            completion_tokens=data.get("completion_tokens", 0),
            total_tokens=data.get("total_tokens", 0),
        ),
        finish_reason=data.get("finish_reason"),
        tool_calls=calls,
        raw_parts=_restore_raw_parts(data.get("raw_parts")),
    )


def _in_langgraph() -> bool:
    try:
        from langgraph.config import get_config
        get_config()
        return True
    except Exception:
        return False


async def _call_mcp(mcp, name: str, args: dict) -> tuple[str, bool]:
    call_result = getattr(mcp, "call_result", None)
    if callable(call_result):
        return await call_result(name, args)
    text = await mcp.call(name, args)
    is_error = isinstance(text, str) and text.startswith("ERROR:")
    return str(text), is_error


async def _execute_llm_round(
    req_data: dict, model: str, stream: bool, can_call_tools: bool
) -> dict:
    deltas = events.DeltaStream()

    async def on_event(event: dict) -> None:
        if event.get("kind") == "reset":
            deltas.reset(event.get("reason", ""))
            return
        await events.model_event(event)

    req = ChatRequest(
        messages=req_data["messages"],
        temperature=req_data["temperature"],
        max_tokens=req_data["max_tokens"],
        tools=req_data["tools"],
    )
    try:
        result = await chat(req, model, on_delta=deltas if stream else None, on_event=on_event)
    except LLMError as exc:
        deltas.close(flush=True)
        raise AgentExecutionError(str(exc), node_name=events.current_node()) from exc
    except BaseException:
        deltas.close(flush=False)
        raise

    if result.tool_calls and can_call_tools:
        # The text of a tool round is the model thinking out loud: clear it
        # from the live view so only the final answer remains.
        deltas.reset("tool_round")
        deltas.close(flush=False)
    else:
        deltas.close(flush=True)
    return _serialize_chat_result(result)


@task(name="_llm_round")
async def _llm_round_task(
    req_data: dict, model: str, stream: bool, can_call_tools: bool
) -> dict:
    return await _execute_llm_round(req_data, model, stream, can_call_tools)


async def _execute_mcp_tool(
    name: str,
    args: dict,
    expected_server_version: int,
    expected_read_only: bool,
) -> dict:
    mcp = get_mcp()
    live_tool = mcp.get(name)
    if live_tool is None:
        return {"text": "ERROR: tool is no longer available; refusing to execute.", "status": "error"}
    live_version = _server_version(mcp, getattr(live_tool, "server", ""))
    if live_version != expected_server_version or bool(live_tool.read_only) != expected_read_only:
        return {
            "text": "ERROR: tool changed or reconfigured after approval; refusing to execute.",
            "status": "error",
        }
    events.activity(f"Calling {name}", phase="tool", tool=name)
    try:
        text, is_error = await _call_mcp(mcp, name, args)
        return {"text": text, "status": "error" if is_error else "ok"}
    except asyncio.TimeoutError:
        return {"text": "ERROR: tool call timed out.", "status": "error"}
    except Exception as exc:
        return {"text": f"ERROR: {exc}", "status": "error"}


@task(name="_mcp_tool_call")
async def _mcp_tool_task(
    name: str,
    args: dict,
    expected_server_version: int,
    expected_read_only: bool,
) -> dict:
    return await _execute_mcp_tool(name, args, expected_server_version, expected_read_only)


async def run_with_tools(*, system_prompt, user_content, model, temperature,
                         max_tokens, tool_names, stream: bool = True,
                         messages: Optional[list] = None) -> AgentResult:
    """Model -> tool calls -> MCP -> model ... until a final answer, streaming
    the visible text of every round to the UI. With no tools assigned it is a
    single streamed completion.

    Inside a LangGraph node, each LLM round and MCP tool execution is wrapped
    in a checkpointed ``@task`` so resuming after ``interrupt()`` replays cached
    outputs without re-calling the LLM or re-executing earlier tools. Every
    approval payload carries a SHA-256 fingerprint verified alongside live tool
    metadata right before execution.
    """
    require_llm()
    mcp = get_mcp()
    allowed_list = list(dict.fromkeys(tool_names or []))
    allowed = set(allowed_list)
    specs = mcp.tool_specs(allowed_list)
    if messages is None:
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_content},
        ]
    else:
        messages = list(messages)

    tool_log: list[dict] = []
    tokens = 0
    total_calls = 0
    rejected_calls = 0
    max_rejected_calls = max(MAX_TOOL_CALLS, 8)
    start = time.perf_counter()
    result: Optional[ChatResult] = None
    step = 0
    use_tasks = _in_langgraph()

    for step in range(MAX_TOOL_STEPS + 1):
        use_tools = bool(specs) and step < MAX_TOOL_STEPS and total_calls < MAX_TOOL_CALLS
        req_data = {
            "messages": messages,
            "temperature": min(temperature, TOOL_TEMPERATURE_CAP) if use_tools else temperature,
            "max_tokens": max_tokens,
            "tools": specs if use_tools else None,
        }
        try:
            if use_tasks:
                raw_result = await _llm_round_task(req_data, model, stream, use_tools)
            else:
                raw_result = await _execute_llm_round(req_data, model, stream, use_tools)
        except AgentExecutionError as exc:
            exc.node_name = exc.node_name or events.current_node()
            exc.tokens = tokens
            exc.tool_calls = list(tool_log)
            raise
        result = _deserialize_chat_result(raw_result)
        round_tokens = result.usage.total_tokens
        if not round_tokens:
            round_tokens = _approx_tokens(
                *_messages_text(messages),
                result.text or "",
                *[_safe_json_dumps(tc.arguments) for tc in (result.tool_calls or [])],
            )
        tokens += round_tokens

        # Final answer, or the last allowed round-trip: stop here.
        if not result.tool_calls or not use_tools:
            break

        assistant = {
            "role": "assistant",
            "content": result.text or "",
            "tool_calls": [
                {"id": tc.id, "type": "function",
                 "function": {"name": tc.name, "arguments": _safe_json_dumps(tc.arguments)}}
                for tc in result.tool_calls
            ],
        }
        if result.model.provider == "gemini" and result.raw_parts:
            assistant["_gemini_parts"] = result.raw_parts
        messages.append(assistant)

        for call in result.tool_calls:
            name = call.name
            t0 = time.perf_counter()
            tool = mcp.get(name)
            parse_error = getattr(call, "parse_error", None)
            if parse_error:
                args, arg_error = None, f"invalid JSON arguments: {parse_error}"
            else:
                args, arg_error = _parse_args(call.arguments)

            status = "ok"
            if arg_error:
                rejected_calls += 1
                text, status = f"ERROR: {arg_error}", "error"
            elif total_calls >= MAX_TOOL_CALLS:
                rejected_calls += 1
                text, status = (
                    "ERROR: tool call limit reached for this run. "
                    "Answer using the information you already have.", "error")
            elif tool is None or name not in allowed:
                rejected_calls += 1
                text, status = "ERROR: tool not available to this agent.", "error"
            else:
                assert args is not None
                total_calls += 1
                server_version = _server_version(mcp, getattr(tool, "server", ""))
                read_only = bool(tool.read_only)
                fingerprint = _tool_fingerprint(name, args, server_version)
                approved = True
                fp_mismatch = False
                if not read_only:
                    # Pauses the graph; main.py resumes it with Command(resume=...)
                    decision = interrupt({
                        "type": "tool_approval",
                        "tool": name,
                        "arguments": args,
                        "fingerprint": fingerprint,
                    })
                    approved = isinstance(decision, dict) and decision.get("approved") is True
                    if approved and "fingerprint" in decision and decision.get("fingerprint") != fingerprint:
                        approved = False
                        fp_mismatch = True

                if fp_mismatch:
                    text, status = "ERROR: tool call changed after approval; approval rejected", "error"
                elif not approved:
                    text, status = "DENIED by human reviewer. Do not retry.", "denied"
                else:
                    if use_tasks:
                        exec_out = await _mcp_tool_task(name, args, server_version, read_only)
                    else:
                        exec_out = await _execute_mcp_tool(name, args, server_version, read_only)
                    text, status = exec_out["text"], exec_out["status"]

            if rejected_calls <= max_rejected_calls or status != "error" or (tool is not None and name in allowed and not arg_error):
                tool_log.append({
                    "tool": name,
                    "arguments": _sanitize_log_args(args if args is not None else call.arguments),
                    "status": status,
                    "read_only": bool(tool.read_only) if tool else None,
                    "ms": int((time.perf_counter() - t0) * 1000),
                })
            messages.append({"role": "tool", "tool_call_id": call.id, "name": name, "content": text})

    artifact = (result.text if result else "") or ""
    if not artifact.strip():
        if result and result.tool_calls and step >= MAX_TOOL_STEPS:
            artifact = "[no final answer produced - tool step limit reached]"
        elif tool_log:
            artifact = "[no final answer produced - empty response]"
        else:
            artifact = ""

    return AgentResult(
        artifact=artifact,
        tokens=tokens,
        latency_ms=int((time.perf_counter() - start) * 1000),
        truncated=bool(result and result.truncated),
        tool_calls=tool_log,
        model=str(result.model) if result else "",
    )
