"""Gemini provider (official `google-genai` SDK, streamed generate_content).

Supports system instructions, JSON output, function calling (for MCP tools)
and Google Search grounding, which returns the sources behind every claim.
"""
from __future__ import annotations

import json
import os
from typing import Any, Callable, Optional

from core.llm.models import key_for
from core.llm.text import ThinkFilter, strip_think
from core.llm.types import (
    ChatRequest, ChatResult, DeltaFn, Grounding, LLMError, ModelRef, Source, ToolCall, Usage,
)

# Models that rejected a thinking config once are called without one after.
_NO_THINKING: set[str] = set()


def _attr(obj: Any, name: str, default=None):
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def classify(exc: Exception, model: str = "") -> LLMError:
    """Map a google-genai (or httpx) exception to an LLMError kind."""
    if isinstance(exc, LLMError):
        return exc
    code = _attr(exc, "code") if isinstance(_attr(exc, "code"), int) else _attr(exc, "status_code")
    text = str(exc)
    low = text.lower()
    name = type(exc).__name__
    if name in {"TimeoutException", "ReadTimeout", "ConnectTimeout", "TimeoutError"}:
        kind = "timeout"
    elif name in {"ConnectError", "RemoteProtocolError", "NetworkError"}:
        kind = "unavailable"
    elif code == 429 or "resource_exhausted" in low:
        kind = "rate_limit"
    elif code in (401, 403) or "api key not valid" in low or "api_key_invalid" in low or "permission_denied" in low:
        kind = "auth"
    elif code == 404 or ("not found" in low and "model" in low):
        kind = "model_missing"
    elif isinstance(code, int) and code >= 500:
        kind = "unavailable"
    elif code == 400:
        if "thinking" in low:
            kind = "unsupported_thinking"
        elif "google_search" in low or "grounding" in low or "search" in low:
            kind = "unsupported_search"
        elif "function" in low or "tool" in low:
            kind = "unsupported_tools"
        elif "response_mime_type" in low or "json" in low:
            kind = "unsupported_json"
        else:
            kind = "bad_request"
    else:
        kind = "error"
    return LLMError(text or name, kind=kind, status=code if isinstance(code, int) else None, model=model)


def thinking_config(model_id: str):
    """Keep thinking short for latency. GEMINI_THINKING: off | low | high | auto."""
    from google.genai import types

    mode = (os.getenv("GEMINI_THINKING", "low") or "low").strip().lower()
    if mode == "auto" or model_id in _NO_THINKING:
        return None
    low_id = model_id.lower()
    if "gemini-2.5" in low_id or "gemini-2.0" in low_id:
        if "2.0" in low_id:
            return None                       # 2.0 models have no thinking
        is_pro = "pro" in low_id
        budget = {"off": 128 if is_pro else 0, "low": 512, "high": -1}.get(mode, 512)
        return types.ThinkingConfig(thinking_budget=budget)
    level = {"off": "low", "low": "low", "high": "high"}.get(mode, "low")
    return types.ThinkingConfig(thinking_level=level)


def to_contents(messages: list[dict]):
    """Role/content messages -> (system_instruction, list[Content])."""
    from google.genai import types

    system_parts: list[str] = []
    contents: list = []
    call_names: dict[str, str] = {}
    pending_responses: list = []

    def flush_responses():
        if pending_responses:
            contents.append(types.Content(role="user", parts=list(pending_responses)))
            pending_responses.clear()

    for m in messages:
        role = m.get("role")
        content = m.get("content") or ""
        if role == "system":
            if content:
                system_parts.append(content)
            continue
        if role == "tool":
            name = call_names.get(m.get("tool_call_id", ""), m.get("name") or "tool")
            pending_responses.append(types.Part.from_function_response(name=name, response={"result": content}))
            continue
        flush_responses()
        if role == "assistant":
            raw = m.get("_gemini_parts")
            if raw:
                contents.append(types.Content(role="model", parts=list(raw)))
            else:
                parts = [types.Part(text=content)] if content else []
                for tc in m.get("tool_calls") or []:
                    fn = tc.get("function", {})
                    args = fn.get("arguments")
                    if isinstance(args, str):
                        try:
                            args = json.loads(args) if args.strip() else {}
                        except json.JSONDecodeError:
                            args = {}
                    parts.append(types.Part(function_call=types.FunctionCall(name=fn.get("name"), args=args or {})))
                if parts:
                    contents.append(types.Content(role="model", parts=parts))
            for tc in m.get("tool_calls") or []:
                call_names[tc.get("id", "")] = tc.get("function", {}).get("name", "tool")
            continue
        contents.append(types.Content(role="user", parts=[types.Part(text=content)]))
    flush_responses()
    return ("\n\n".join(system_parts) or None), contents


def build_config(model_id: str, req: ChatRequest, *, thinking: bool = True):
    from google.genai import types

    system, _ = to_contents(req.messages)
    cfg: dict = {
        "temperature": req.temperature,
        "max_output_tokens": req.max_tokens,
    }
    if system:
        cfg["system_instruction"] = system
    if req.web_search:
        cfg["tools"] = [types.Tool(google_search=types.GoogleSearch())]
    elif req.tools:
        decls = []
        for spec in req.tools:
            fn = spec.get("function", spec)
            decls.append(types.FunctionDeclaration(
                name=fn["name"],
                description=fn.get("description") or "",
                parameters_json_schema=fn.get("parameters") or {"type": "object", "properties": {}},
            ))
        cfg["tools"] = [types.Tool(function_declarations=decls)]
        cfg["automatic_function_calling"] = types.AutomaticFunctionCallingConfig(disable=True)
    if req.json_mode and not req.web_search:
        cfg["response_mime_type"] = "application/json"
    if thinking:
        tc = thinking_config(model_id)
        if tc is not None:
            cfg["thinking_config"] = tc
    return types.GenerateContentConfig(**cfg)


def parse_grounding(metadata) -> Optional[Grounding]:
    if metadata is None:
        return None
    sources = []
    for chunk in _attr(metadata, "grounding_chunks") or []:
        web = _attr(chunk, "web")
        uri = _attr(web, "uri")
        if not uri:
            sources.append(None)
            continue
        title = _attr(web, "title") or _attr(web, "domain") or uri
        domain = _attr(web, "domain") or (title if "." in title and " " not in title else "")
        sources.append(Source(title=title, url=uri, domain=domain))
    supports = []
    for support in _attr(metadata, "grounding_supports") or []:
        seg = _attr(support, "segment")
        end = _attr(seg, "end_index")
        idx = [i for i in (_attr(support, "grounding_chunk_indices") or []) if isinstance(i, int)]
        if end is not None and idx:
            supports.append((int(end), idx))
    queries = list(_attr(metadata, "web_search_queries") or [])
    if not any(sources) and not queries:
        return None
    # Keep chunk positions stable (supports index into them); drop holes at the end.
    return Grounding(queries=queries, sources=[s or Source(title="", url="") for s in sources], supports=supports)


class GeminiProvider:
    name = "gemini"

    def __init__(self, client_factory: Optional[Callable[[], Any]] = None):
        self._client = None
        self._factory = client_factory

    def _get_client(self):
        if self._client is None:
            if self._factory is not None:
                self._client = self._factory()
            else:
                key = key_for("gemini")
                if not key:
                    raise LLMError("GEMINI_API_KEY is not set.", kind="no_key")
                from google import genai
                from google.genai import types

                timeout_ms = int(float(os.getenv("LLM_REQUEST_TIMEOUT", "180")) * 1000)
                self._client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=timeout_ms))
        return self._client

    async def stream(self, model_id: str, req: ChatRequest, on_delta: Optional[DeltaFn] = None,
                     heartbeat: Optional[Callable[[], None]] = None) -> ChatResult:
        try:
            return await self._stream(model_id, req, on_delta, heartbeat, thinking=True)
        except LLMError as exc:
            if exc.kind != "unsupported_thinking":
                raise
            _NO_THINKING.add(model_id)
            return await self._stream(model_id, req, on_delta, heartbeat, thinking=False)

    async def _stream(self, model_id, req, on_delta, heartbeat, *, thinking: bool) -> ChatResult:
        _, contents = to_contents(req.messages)
        if not contents:
            contents = [" "]
        config = build_config(model_id, req, thinking=thinking)
        text_parts: list[str] = []
        model_parts: list = []
        calls: list[ToolCall] = []
        finish = None
        usage = None
        grounding_meta = None
        think = ThinkFilter()
        try:
            stream = await self._get_client().aio.models.generate_content_stream(
                model=model_id, contents=contents, config=config,
            )
            async for chunk in stream:
                if heartbeat:
                    heartbeat()
                candidates = _attr(chunk, "candidates") or []
                if candidates:
                    cand = candidates[0]
                    for part in _attr(_attr(cand, "content"), "parts") or []:
                        if _attr(part, "thought"):
                            continue
                        model_parts.append(part)
                        text = _attr(part, "text")
                        if text:
                            text_parts.append(text)
                            visible = think.feed(text)
                            if visible and on_delta:
                                await on_delta(visible)
                        fc = _attr(part, "function_call")
                        if fc is not None and _attr(fc, "name"):
                            calls.append(ToolCall(
                                id=_attr(fc, "id") or f"call_{len(calls)}",
                                name=_attr(fc, "name"),
                                arguments=dict(_attr(fc, "args") or {}),
                            ))
                    reason = _attr(cand, "finish_reason")
                    if reason is not None:
                        finish = str(_attr(reason, "name", reason))
                    if _attr(cand, "grounding_metadata") is not None:
                        grounding_meta = _attr(cand, "grounding_metadata")
                usage = _attr(chunk, "usage_metadata") or usage
            tail = think.flush()
            if tail and on_delta:
                await on_delta(tail)
        except LLMError:
            raise
        except Exception as exc:
            raise classify(exc, model_id) from exc

        if (finish or "").upper() in {"SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"} \
                and not text_parts and not calls:
            raise LLMError(f"Gemini blocked the response ({finish}).", kind="bad_request", model=model_id)

        prompt_tokens = _attr(usage, "prompt_token_count", 0) or 0
        completion = (_attr(usage, "candidates_token_count", 0) or 0) + (_attr(usage, "thoughts_token_count", 0) or 0)
        finish_norm = "length" if (finish or "").upper() == "MAX_TOKENS" else (finish or "").lower() or None
        return ChatResult(
            text=strip_think("".join(text_parts)),
            model=ModelRef("gemini", model_id),
            usage=Usage(prompt_tokens=prompt_tokens, completion_tokens=completion,
                        total_tokens=_attr(usage, "total_token_count", 0) or 0),
            finish_reason=finish_norm,
            tool_calls=calls,
            grounding=parse_grounding(grounding_meta),
            raw_parts=model_parts or None,
        )

    async def list_models(self) -> list[str]:
        try:
            pager = await self._get_client().aio.models.list()
            names = []
            async for model in pager:
                actions = _attr(model, "supported_actions") or []
                if actions and "generateContent" not in actions:
                    continue
                names.append((_attr(model, "name") or "").removeprefix("models/"))
            return [n for n in names if n]
        except LLMError:
            raise
        except Exception as exc:
            raise classify(exc) from exc
