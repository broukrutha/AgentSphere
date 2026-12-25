"""Gemini provider (official `google-genai` SDK, streamed generate_content).

Supports system instructions, JSON output, function calling (for MCP tools)
and Google Search grounding, which returns the sources behind every claim.
"""
from __future__ import annotations

import inspect
import json
import math
import os
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from types import SimpleNamespace
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

import httpx

from core.llm.models import key_for
from core.llm.text import _OPEN_RE, ThinkFilter, strip_think
from core.llm.types import (
    ChatRequest, ChatResult, DeltaFn, EventFn, Grounding, LLMError, ModelRef, Source, ToolCall, Usage,
)

# (model_id, mode) pairs that rejected a thinking config once are called without one after.
_NO_THINKING: set[tuple[str, str]] = set()
_RETRY_DELAY_RE = re.compile(r"retrydelay[\"']?\s*[:=]\s*[\"']?(\d+(?:\.\d+)?)s", re.IGNORECASE)
_BLOCK_FINISH_REASONS = {
    "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII",
    "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL",
}


def reset_caches() -> None:
    """Clear provider-level caches (e.g. remembered unsupported thinking configs)."""
    _NO_THINKING.clear()


def _attr(obj: Any, name: str, default=None):
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _thinking_mode() -> str:
    return (os.getenv("GEMINI_THINKING", "low") or "low").strip().lower()


def _env_timeout(name: str = "LLM_REQUEST_TIMEOUT", default: float = 180.0) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return default
    return val if math.isfinite(val) and val > 0 else default


def _parse_retry_after(exc: Exception, text: str) -> Optional[float]:
    response = _attr(exc, "response")
    headers = _attr(response, "headers") or {}
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if isinstance(k, str) and k.lower() == "retry-after" and v is not None:
                raw = str(v).strip()
                if raw:
                    try:
                        val = float(raw)
                        return max(0.0, val) if math.isfinite(val) else None
                    except ValueError:
                        try:
                            dt = parsedate_to_datetime(raw)
                            if dt.tzinfo is None:
                                dt = dt.replace(tzinfo=timezone.utc)
                            delay = (dt - datetime.now(timezone.utc)).total_seconds()
                            return max(0.0, delay) if math.isfinite(delay) else None
                        except (TypeError, ValueError, OverflowError):
                            pass
    match = _RETRY_DELAY_RE.search(text or "")
    if match:
        try:
            val = float(match.group(1))
            return max(0.0, val) if math.isfinite(val) else None
        except ValueError:
            return None
    details = _attr(exc, "details")
    if isinstance(details, (list, dict)):
        raw_details = str(details)
        match = _RETRY_DELAY_RE.search(raw_details)
        if match:
            try:
                val = float(match.group(1))
                return max(0.0, val) if math.isfinite(val) else None
            except ValueError:
                return None
    return None


def classify(exc: Exception, model: Optional[str] = "") -> LLMError:
    """Map a google-genai (or httpx) exception to an LLMError kind."""
    if isinstance(exc, LLMError):
        return exc
    code = _attr(exc, "code") if isinstance(_attr(exc, "code"), int) else _attr(exc, "status_code")
    text = str(exc)
    low = text.lower()
    name = type(exc).__name__
    retry_after = _parse_retry_after(exc, text)

    if isinstance(exc, httpx.TimeoutException) or name in {
        "TimeoutException", "ReadTimeout", "ConnectTimeout", "WriteTimeout", "PoolTimeout", "TimeoutError",
    }:
        kind = "timeout"
    elif isinstance(exc, httpx.TransportError) or name in {
        "ConnectError", "RemoteProtocolError", "NetworkError", "TransportError",
    }:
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
        unsupported = any(p in low for p in ("not supported", "unsupported", "not enabled", "disabled", "cannot"))
        if any(t in low for t in ("thinking", "thinking_config", "thinkingconfig")) and (
            unsupported or any(p in low for p in ("budget", "level", "invalid", "unknown"))
        ):
            kind = "unsupported_thinking"
        elif any(t in low for t in ("google_search", "grounding", "search grounding")) and unsupported:
            kind = "unsupported_search"
        elif any(t in low for t in (
            "function calling", "function_calling", "tool use", "tool_use",
            "function_declarations", "function declarations", "tools",
        )) and unsupported:
            kind = "unsupported_tools"
        elif any(t in low for t in (
            "response_mime_type", "json mode", "json_mode", "structured output", "application/json",
        )) and unsupported:
            kind = "unsupported_json"
        else:
            kind = "bad_request"
    else:
        kind = "error"
    return LLMError(
        text or name, kind=kind, status=code if isinstance(code, int) else None,
        retry_after=retry_after, model=model,
    )


def thinking_config(model_id: str, max_tokens: Optional[int] = None):
    """Keep thinking short for latency. GEMINI_THINKING: off | low | high | auto."""
    from google.genai import types

    mode = _thinking_mode()
    if mode == "auto" or (model_id, mode) in _NO_THINKING:
        return None
    low_id = model_id.lower()
    if "gemini-2.5" in low_id or "gemini-2.0" in low_id:
        if "2.0" in low_id:
            return None                       # 2.0 models have no thinking
        if max_tokens is not None and max_tokens <= 512:
            return None
        is_pro = "pro" in low_id
        budget = {"off": 128 if is_pro else 0, "low": 512, "high": -1}.get(mode, 512)
        if max_tokens is not None and budget > 0:
            budget = max(0, min(budget, max_tokens - 256))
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
            tc_id = m.get("tool_call_id") or ""
            name = (call_names.get(tc_id) if tc_id else None) or m.get("name") or "tool"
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
                    fn = tc.get("function") or {}
                    fn_name = fn.get("name")
                    if not fn_name:
                        continue
                    args = fn.get("arguments")
                    if isinstance(args, str):
                        try:
                            args = json.loads(args) if args.strip() else {}
                        except json.JSONDecodeError:
                            args = {}
                    if not isinstance(args, dict):
                        args = {}
                    parts.append(types.Part(function_call=types.FunctionCall(name=fn_name, args=args)))
                if parts:
                    contents.append(types.Content(role="model", parts=parts))
            for tc in m.get("tool_calls") or []:
                tc_id = tc.get("id")
                fn_name = (tc.get("function") or {}).get("name")
                if tc_id and fn_name:
                    call_names[tc_id] = fn_name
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
            fn = spec.get("function", spec) if isinstance(spec, dict) else {}
            fn_name = fn.get("name") if isinstance(fn, dict) else None
            if not fn_name:
                continue
            decls.append(types.FunctionDeclaration(
                name=fn_name,
                description=fn.get("description") or "",
                parameters_json_schema=fn.get("parameters") or {"type": "object", "properties": {}},
            ))
        if decls:
            cfg["tools"] = [types.Tool(function_declarations=decls)]
            cfg["automatic_function_calling"] = types.AutomaticFunctionCallingConfig(disable=True)
    if req.json_mode and not req.web_search:
        cfg["response_mime_type"] = "application/json"
    if thinking:
        tc = thinking_config(model_id, max_tokens=req.max_tokens)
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
        if not isinstance(uri, str) or not uri.strip():
            sources.append(None)
            continue
        uri = uri.strip()
        try:
            parsed = urlsplit(uri)
        except ValueError:
            sources.append(None)
            continue
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            sources.append(None)
            continue
        raw_title = _attr(web, "title") or ""
        title = raw_title or _attr(web, "domain") or uri
        domain = _attr(web, "domain") or (
            raw_title
            if raw_title and "." in raw_title and " " not in raw_title and "://" not in raw_title
            else (parsed.hostname or "").lower().removeprefix("www.")
        )
        sources.append(Source(title=title, url=uri, domain=domain))
    supports = []
    for support in _attr(metadata, "grounding_supports") or []:
        seg = _attr(support, "segment")
        end = _attr(seg, "end_index")
        idx = [
            i for i in (_attr(support, "grounding_chunk_indices") or [])
            if isinstance(i, int) and not isinstance(i, bool)
        ]
        if end is not None and not isinstance(end, bool) and idx:
            supports.append((int(end), idx))
    queries = list(_attr(metadata, "web_search_queries") or [])
    if not any(sources) and not queries:
        return None
    # Keep chunk positions stable (supports index into them); drop holes at the end.
    return Grounding(queries=queries, sources=[s or Source(title="", url="") for s in sources], supports=supports)


def _merge_grounding(acc: dict, meta: Any) -> None:
    if meta is None:
        return
    chunks = list(_attr(meta, "grounding_chunks") or [])
    if chunks and len(chunks) >= len(acc["chunks"]):
        acc["chunks"] = chunks
    supports = list(_attr(meta, "grounding_supports") or [])
    if supports:
        if len(supports) >= len(acc["supports"]):
            acc["supports"] = supports
    for q in _attr(meta, "web_search_queries") or []:
        if q and q not in acc["queries"]:
            acc["queries"].append(q)
    acc["seen"] = True


async def _close_obj(obj: Any) -> None:
    if obj is None:
        return
    for name in ("aclose", "close"):
        closer = getattr(obj, name, None)
        if callable(closer):
            try:
                res = closer()
                if inspect.isawaitable(res):
                    await res
                return
            except Exception:
                return


class GeminiProvider:
    name = "gemini"

    def __init__(self, client_factory: Optional[Callable[[], Any]] = None):
        self._client = None
        self._client_key: Optional[str] = None
        self._factory = client_factory

    def _get_client(self):
        if self._factory is not None:
            if self._client is None:
                self._client = self._factory()
            return self._client
        key = key_for("gemini")
        if not key:
            self._client = None
            self._client_key = None
            raise LLMError("GEMINI_API_KEY is not set.", kind="no_key")
        if self._client is None or self._client_key != key:
            from google import genai
            from google.genai import types

            timeout_ms = int(_env_timeout("LLM_REQUEST_TIMEOUT", 180.0) * 1000)
            self._client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=timeout_ms))
            self._client_key = key
        return self._client

    async def aclose(self) -> None:
        client, self._client, self._client_key = self._client, None, None
        if client is None:
            return
        aio = getattr(client, "aio", None)
        if aio is not None and callable(getattr(aio, "aclose", None)):
            await _close_obj(aio)
        await _close_obj(client)

    async def stream(self, model_id: str, req: ChatRequest, on_delta: Optional[DeltaFn] = None,
                     heartbeat: Optional[Callable[[], None]] = None,
                     on_event: Optional[EventFn] = None) -> ChatResult:
        mode = _thinking_mode()
        emitted = False

        async def tracked_delta(text: str) -> None:
            nonlocal emitted
            emitted = True
            if on_delta:
                await on_delta(text)

        delta_cb = tracked_delta if on_delta else None
        try:
            return await self._stream(model_id, req, delta_cb, heartbeat, thinking=True)
        except LLMError as exc:
            if exc.kind != "unsupported_thinking":
                raise
            _NO_THINKING.add((model_id, mode))
            if emitted and on_event is not None:
                await on_event({"kind": "reset", "reason": "unsupported_thinking", "model": f"gemini:{model_id}"})
            return await self._stream(model_id, req, delta_cb, heartbeat, thinking=False)

    async def _stream(self, model_id, req, on_delta, heartbeat, *, thinking: bool) -> ChatResult:
        text_parts: list[str] = []
        model_parts: list = []
        calls: list[ToolCall] = []
        finish = None
        block_reason = None
        usage = None
        grounding_acc = {"chunks": [], "supports": [], "queries": [], "seen": False}
        think = ThinkFilter()
        stream = None
        try:
            try:
                _, contents = to_contents(req.messages)
                if not contents:
                    contents = [" "]
                config = build_config(model_id, req, thinking=thinking)
                stream = await self._get_client().aio.models.generate_content_stream(
                    model=model_id, contents=contents, config=config,
                )
                iterator = stream.__aiter__()
            except LLMError:
                raise
            except Exception as exc:
                raise classify(exc, model_id) from exc

            while True:
                try:
                    chunk = await iterator.__anext__()
                except StopAsyncIteration:
                    break
                except LLMError:
                    raise
                except Exception as exc:
                    raise classify(exc, model_id) from exc

                pf = _attr(chunk, "prompt_feedback")
                br = _attr(pf, "block_reason")
                if br is not None:
                    block_reason = str(_attr(br, "name", br))

                chunk_usage = _attr(chunk, "usage_metadata")
                meaningful = bool(chunk_usage or br)
                pending_visible: list[str] = []
                candidates = _attr(chunk, "candidates") or []
                if candidates:
                    cand = candidates[0]
                    for part in _attr(_attr(cand, "content"), "parts") or []:
                        if _attr(part, "thought"):
                            continue
                        model_parts.append(part)
                        text = _attr(part, "text")
                        if text:
                            meaningful = True
                            text_parts.append(text)
                            visible = think.feed(text)
                            if visible:
                                pending_visible.append(visible)
                        fc = _attr(part, "function_call")
                        if fc is not None and _attr(fc, "name"):
                            meaningful = True
                            fc_args = _attr(fc, "args")
                            calls.append(ToolCall(
                                id=_attr(fc, "id") or f"call_{len(calls)}",
                                name=_attr(fc, "name"),
                                arguments=dict(fc_args) if isinstance(fc_args, dict) else {},
                            ))
                    reason = _attr(cand, "finish_reason")
                    if reason is not None:
                        meaningful = True
                        finish = str(_attr(reason, "name", reason))
                    gm = _attr(cand, "grounding_metadata")
                    if gm is not None:
                        meaningful = True
                        _merge_grounding(grounding_acc, gm)
                usage = chunk_usage or usage
                if meaningful and heartbeat:
                    heartbeat()
                if pending_visible and on_delta:
                    await on_delta("".join(pending_visible))

            tail = think.flush()
            if tail and on_delta:
                await on_delta(tail)
        finally:
            await _close_obj(stream)

        if not text_parts and not calls:
            if block_reason and block_reason.upper() not in {"BLOCK_REASON_UNSPECIFIED", "NONE", ""}:
                raise LLMError(f"Gemini blocked the prompt ({block_reason}).", kind="bad_request", model=model_id)
            if (finish or "").upper() in _BLOCK_FINISH_REASONS:
                raise LLMError(f"Gemini blocked the response ({finish}).", kind="bad_request", model=model_id)

        grounding_meta = (
            SimpleNamespace(
                grounding_chunks=grounding_acc["chunks"],
                grounding_supports=grounding_acc["supports"],
                web_search_queries=grounding_acc["queries"],
            )
            if grounding_acc["seen"]
            else None
        )
        grounding = parse_grounding(grounding_meta)
        raw_text = "".join(text_parts)
        final_text = (
            raw_text
            if (grounding and grounding.supports and not _OPEN_RE.search(raw_text))
            else strip_think(raw_text)
        )
        prompt_tokens = (_attr(usage, "prompt_token_count", 0) or 0) + (
            _attr(usage, "tool_use_prompt_token_count", 0) or 0
        )
        completion = (_attr(usage, "candidates_token_count", 0) or 0) + (_attr(usage, "thoughts_token_count", 0) or 0)
        finish_norm = "length" if (finish or "").upper() == "MAX_TOKENS" else (finish or "").lower() or None
        return ChatResult(
            text=final_text,
            model=ModelRef("gemini", model_id),
            usage=Usage(prompt_tokens=prompt_tokens, completion_tokens=completion,
                        total_tokens=_attr(usage, "total_token_count", 0) or 0),
            finish_reason=finish_norm,
            tool_calls=calls,
            grounding=grounding,
            raw_parts=model_parts or None,
        )

    async def list_models(self) -> list[str]:
        pager = None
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
            raise classify(exc, model=None) from exc
        finally:
            await _close_obj(pager)
