"""Shared agent plumbing on top of core.llm: results, errors and the
streamed MCP tool loop that every specialist runs through.

Providers are Groq and Gemini (see core/llm). Set GROQ_API_KEY,
GEMINI_API_KEY or both; with both, a failing model falls over to the other
provider automatically.
"""
import asyncio
import json
import os
import time
from dataclasses import dataclass, field
from typing import Optional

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
from core.mcp_client import get_mcp

load_dotenv()

# Model ids as strings, for registry defaults and agent constants.
DEFAULT_FAST_MODEL = str(default_fast())
DEFAULT_STRONG_MODEL = str(default_strong())
DEFAULT_GEMINI_MODEL = str(gemini_strong())

__all__ = [
    "AgentResult", "AgentExecutionError", "DEFAULT_FAST_MODEL", "DEFAULT_STRONG_MODEL",
    "DEFAULT_GEMINI_MODEL", "normalize_model", "require_llm", "require_token", "resolve_model",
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

    def __init__(self, message: str, node_name: Optional[str] = None):
        super().__init__(message)
        self.node_name = node_name


def require_llm() -> list[str]:
    """Fail fast, with a helpful message, when no provider key is set."""
    providers = configured_providers()
    if not providers:
        raise AgentExecutionError(
            "No LLM key is configured. Add GROQ_API_KEY (https://console.groq.com/keys) "
            "and/or GEMINI_API_KEY (https://aistudio.google.com/apikey) to backend/.env."
        )
    return providers


require_token = require_llm  # older name


# ---------------------------------------------------------------------------
# Tool-calling loop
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


def _approx_tokens(*texts: str) -> int:
    return sum(len((t or "").split()) for t in texts)


@task
async def _approved_write(name: str, args: dict) -> str:
    """Keep a completed write across later interrupts in the same agent."""
    try:
        return await get_mcp().call(name, args)
    except asyncio.TimeoutError:
        return "ERROR: tool call timed out."
    except Exception as exc:
        return f"ERROR: {exc}"


def _approved(request: dict) -> bool:
    # Resuming a node starts its Python function again. The model can propose
    # a different operation this time. Bind consent to the reviewed JSON,
    # including value types (Python otherwise treats True and 1 as equal).
    decision = interrupt(request)
    if not isinstance(decision, dict) or decision.get("approved") is not True:
        return False
    return json.dumps(decision.get("request"), sort_keys=True) == json.dumps(request, sort_keys=True)


async def run_with_tools(*, system_prompt, user_content, model, temperature,
                         max_tokens, tool_names, stream: bool = True,
                         messages: Optional[list] = None) -> AgentResult:
    """Model -> tool calls -> MCP -> model ... until a final answer, streaming
    the visible text of every round to the UI. With no tools assigned it is a
    single streamed completion."""
    require_llm()
    mcp = get_mcp()
    allowed = set(tool_names or [])
    specs = mcp.tool_specs(list(allowed))
    messages = list(messages or [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_content},
    ])
    tool_log: list[dict] = []
    tokens = 0
    total_calls = 0
    start = time.perf_counter()
    result = None
    deltas = events.DeltaStream()

    async def on_event(event: dict) -> None:
        if event.get("kind") == "reset":
            deltas.reset(event.get("reason", ""))
            return
        await events.model_event(event)

    for step in range(MAX_TOOL_STEPS + 1):
        use_tools = bool(specs) and step < MAX_TOOL_STEPS
        req = ChatRequest(
            messages=messages,
            temperature=min(temperature, TOOL_TEMPERATURE_CAP) if specs else temperature,
            max_tokens=max_tokens,
            tools=specs if use_tools else None,
        )
        try:
            result = await chat(req, model, on_delta=deltas if stream else None, on_event=on_event)
        except LLMError as exc:
            deltas.flush()
            raise AgentExecutionError(str(exc)) from exc
        deltas.flush()
        tokens += result.usage.total_tokens

        # Final answer, or the last allowed round-trip: stop here.
        if not result.tool_calls or step >= MAX_TOOL_STEPS:
            break

        # The text of a tool round is the model thinking out loud: clear it
        # from the live view so only the final answer remains.
        deltas.reset("tool_round")
        assistant = {
            "role": "assistant",
            "content": result.text or "",
            "tool_calls": [
                {"id": tc.id, "type": "function",
                 "function": {"name": tc.name, "arguments": json.dumps(tc.arguments)}}
                for tc in result.tool_calls
            ],
        }
        if result.model.provider == "gemini" and result.raw_parts:
            assistant["_gemini_parts"] = result.raw_parts
        messages.append(assistant)

        for call in result.tool_calls:
            name, args = call.name, _parse_args(call.arguments)
            t0 = time.perf_counter()
            tool = mcp.get(name)
            status = "ok"
            if total_calls >= MAX_TOOL_CALLS:
                text, status = (
                    "ERROR: tool call limit reached for this run. "
                    "Answer using the information you already have.", "error")
            elif tool is None or name not in allowed:
                text, status = "ERROR: tool not available to this agent.", "error"
            else:
                total_calls += 1
                approved = tool.read_only or _approved({"type": "tool_approval", "tool": name, "arguments": args})
                if not approved:
                    text, status = "DENIED by human reviewer. Do not retry.", "denied"
                else:
                    events.activity(f"Calling {name}", phase="tool", tool=name)
                    try:
                        text = await mcp.call(name, args) if tool.read_only else await _approved_write(name, args)
                    except asyncio.TimeoutError:
                        text, status = "ERROR: tool call timed out.", "error"
                    except Exception as exc:
                        text, status = f"ERROR: {exc}", "error"
            if status == "ok" and text.startswith("ERROR:"):
                status = "error"          # the MCP server itself reported an error
            tool_log.append({
                "tool": name, "arguments": args, "status": status,
                "read_only": bool(tool.read_only) if tool else None,
                "ms": int((time.perf_counter() - t0) * 1000),
            })
            messages.append({"role": "tool", "tool_call_id": call.id, "name": name, "content": text})

    artifact = (result.text if result else "") or ""
    if not artifact.strip():
        artifact = "[no final answer produced - tool step limit reached]" if tool_log else ""

    return AgentResult(
        artifact=artifact,
        tokens=tokens or _approx_tokens(system_prompt, user_content, artifact),
        latency_ms=int((time.perf_counter() - start) * 1000),
        truncated=bool(result and result.truncated),
        tool_calls=tool_log,
        model=str(result.model) if result else "",
    )
