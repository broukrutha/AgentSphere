"""Groq provider (official `groq` SDK, streamed chat completions)."""
from __future__ import annotations

import inspect
import json
import math
import os
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

import httpx

from core.llm.models import key_for
from core.llm.text import ThinkFilter, strip_think
from core.llm.types import (
    ChatRequest, ChatResult, DeltaFn, Grounding, LLMError, ModelRef, Source, ToolCall, Usage,
)

_REASONING_PREFIXES = ("qwen/qwen3", "deepseek-r1", "deepseek/")


def _attr(obj: Any, name: str, default=None):
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _domain(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        host = ""
    return host.removeprefix("www.")


def _env_timeout(name: str = "LLM_REQUEST_TIMEOUT", default: float = 180.0) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return default
    return val if math.isfinite(val) and val > 0 else default


def _parse_retry_after(headers: Any) -> Optional[float]:
    if not headers or not hasattr(headers, "items"):
        return None
    raw = None
    for k, v in headers.items():
        if isinstance(k, str) and k.lower() == "retry-after":
            raw = v
            break
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        val = float(text)
        return max(0.0, val) if math.isfinite(val) else None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delay = (dt - datetime.now(timezone.utc)).total_seconds()
        return max(0.0, delay) if math.isfinite(delay) else None
    except (TypeError, ValueError, OverflowError):
        return None


def classify(exc: Exception, model: Optional[str] = "") -> LLMError:
    """Map a Groq SDK (or httpx) exception to an LLMError kind."""
    if isinstance(exc, LLMError):
        return exc
    status = _attr(exc, "status_code")
    text = str(exc)
    low = text.lower()
    name = type(exc).__name__
    response = _attr(exc, "response")
    headers = _attr(response, "headers") or {}
    retry_after = _parse_retry_after(headers)

    if isinstance(exc, httpx.TimeoutException) or name in {
        "APITimeoutError", "TimeoutException", "ReadTimeout", "ConnectTimeout",
        "WriteTimeout", "PoolTimeout", "TimeoutError",
    }:
        kind = "timeout"
    elif isinstance(exc, httpx.TransportError) or name in {
        "APIConnectionError", "ConnectError", "RemoteProtocolError", "NetworkError", "TransportError",
    }:
        kind = "unavailable"
    elif status == 429 or name == "RateLimitError":
        kind = "rate_limit"
    elif status in (401, 403) or name in {"AuthenticationError", "PermissionDeniedError"}:
        kind = "auth"
    elif (
        status == 404
        or "model_not_found" in low
        or "model_decommissioned" in low
        or ("model" in low and ("does not exist" in low or "decommissioned" in low))
    ):
        kind = "model_missing"
    elif status is not None and status >= 500:
        kind = "unavailable"
    elif status == 413:
        if any(tok in low for tok in ("tokens per minute", "tpm", "rate limit", "rate_limit")):
            kind = "rate_limit"
        else:
            kind = "bad_request"
    elif status in (400, 422):
        if "tool" in low or "function" in low:
            kind = "unsupported_tools"
        elif "response_format" in low or "json mode" in low or "json_object" in low:
            kind = "unsupported_json"
        else:
            kind = "bad_request"
    else:
        kind = "error"
    return LLMError(text or name, kind=kind, status=status, retry_after=retry_after, model=model)


def _clean_messages(messages: list[dict]) -> list[dict]:
    """Drop private keys (e.g. another provider's raw parts) before sending."""
    out = []
    for m in messages:
        msg = {k: v for k, v in m.items() if not k.startswith("_")}
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            cleaned_calls = []
            for tc in msg["tool_calls"]:
                fn = tc.get("function") or {}
                raw_args = fn.get("arguments")
                if raw_args is None:
                    args_str = "{}"
                elif isinstance(raw_args, str):
                    args_str = raw_args
                else:
                    args_str = json.dumps(raw_args)
                cleaned_calls.append({
                    "id": tc.get("id", ""),
                    "type": "function",
                    "function": {"name": fn.get("name", ""), "arguments": args_str},
                })
            msg["tool_calls"] = cleaned_calls
        out.append(msg)
    return out


class GroqProvider:
    name = "groq"

    def __init__(self, client_factory: Optional[Callable[[], Any]] = None):
        self._client = None
        self._client_config: Optional[tuple[str, Optional[str]]] = None
        self._factory = client_factory

    def _get_client(self):
        if self._factory is not None:
            if self._client is None:
                self._client = self._factory()
            return self._client
        key = key_for("groq")
        base_url = os.getenv("GROQ_BASE_URL") or None
        if not key:
            self._client = None
            self._client_config = None
            raise LLMError("GROQ_API_KEY is not set.", kind="no_key")
        if self._client is None or self._client_config != (key, base_url):
            from groq import AsyncGroq  # imported lazily: optional at import time

            self._client = AsyncGroq(
                api_key=key,
                base_url=base_url,
                max_retries=0,          # the router owns retries and fallback
                timeout=_env_timeout("LLM_REQUEST_TIMEOUT", 180.0),
            )
            self._client_config = (key, base_url)
        return self._client

    async def aclose(self) -> None:
        client, self._client, self._client_config = self._client, None, None
        if client is None:
            return
        closer = getattr(client, "close", None) or getattr(client, "aclose", None)
        if callable(closer):
            res = closer()
            if inspect.isawaitable(res):
                await res

    def build_kwargs(self, model_id: str, req: ChatRequest) -> dict:
        kwargs: dict = {
            "model": model_id,
            "messages": _clean_messages(req.messages),
            "temperature": req.temperature,
            "max_completion_tokens": req.max_tokens,
            "stream": True,
        }
        if req.json_mode:
            kwargs["response_format"] = {"type": "json_object"}
        if req.tools:
            kwargs["tools"] = req.tools
            kwargs["tool_choice"] = "auto"
        if model_id.lower().startswith(_REASONING_PREFIXES):
            kwargs["reasoning_format"] = "hidden"
        return kwargs

    async def stream(self, model_id: str, req: ChatRequest, on_delta: Optional[DeltaFn] = None,
                     heartbeat: Optional[Callable[[], None]] = None) -> ChatResult:
        kwargs = self.build_kwargs(model_id, req)
        text_parts: list[str] = []
        calls: dict[int, dict] = {}
        sources: dict[str, Source] = {}
        finish = None
        usage = None
        think = ThinkFilter()
        stream = None
        try:
            try:
                stream = await self._get_client().chat.completions.create(**kwargs)
                iterator = stream.__aiter__()
            except LLMError:
                raise
            except Exception as exc:  # SDK, network and validation errors
                raise classify(exc, model_id) from exc

            while True:
                try:
                    chunk = await iterator.__anext__()
                except StopAsyncIteration:
                    break
                except LLMError:
                    raise
                except Exception as exc:  # SDK, network and validation errors
                    raise classify(exc, model_id) from exc

                chunk_usage = _attr(chunk, "usage") or _attr(_attr(chunk, "x_groq"), "usage")
                meaningful = bool(chunk_usage)
                pending_visible: list[str] = []
                for choice in _attr(chunk, "choices") or []:
                    delta = _attr(choice, "delta")
                    content = _attr(delta, "content")
                    if content:
                        meaningful = True
                        text_parts.append(content)
                        visible = think.feed(content)
                        if visible:
                            pending_visible.append(visible)
                    for tc in _attr(delta, "tool_calls") or []:
                        meaningful = True
                        idx = _attr(tc, "index")
                        if idx is None:
                            idx = len(calls)
                        slot = calls.setdefault(idx, {"id": "", "name": "", "args": ""})
                        if _attr(tc, "id"):
                            slot["id"] = _attr(tc, "id")
                        fn = _attr(tc, "function")
                        if _attr(fn, "name"):
                            slot["name"] += _attr(fn, "name")
                        if _attr(fn, "arguments"):
                            slot["args"] += _attr(fn, "arguments")
                    for tool in _attr(delta, "executed_tools") or []:
                        results = _attr(_attr(tool, "search_results"), "results") or []
                        if results:
                            meaningful = True
                        for r in results:
                            url = _attr(r, "url")
                            if url and url not in sources:
                                dom = _domain(url)
                                sources[url] = Source(title=_attr(r, "title") or dom, url=url, domain=dom)
                    if _attr(choice, "finish_reason"):
                        meaningful = True
                        finish = _attr(choice, "finish_reason")
                usage = chunk_usage or usage
                if meaningful and heartbeat:
                    heartbeat()
                if pending_visible and on_delta:
                    await on_delta("".join(pending_visible))

            tail = think.flush()
            if tail and on_delta:
                await on_delta(tail)
        finally:
            if stream is not None:
                closer = getattr(stream, "close", None) or getattr(stream, "aclose", None)
                if callable(closer):
                    try:
                        res = closer()
                        if inspect.isawaitable(res):
                            await res
                    except Exception:
                        pass

        tool_calls = []
        for idx in sorted(calls):
            slot = calls[idx]
            name = (slot["name"] or "").strip()
            if not name:
                continue
            raw_args = slot["args"]
            parse_error: Optional[str] = None
            if raw_args.strip():
                try:
                    parsed = json.loads(raw_args)
                    if isinstance(parsed, dict):
                        args = parsed
                    else:
                        args = {}
                        parse_error = f"Invalid JSON arguments: expected object, got {type(parsed).__name__}"
                except json.JSONDecodeError as exc:
                    args = {}
                    parse_error = f"Invalid JSON arguments: {exc.msg}"
            else:
                args = {}
            tool_calls.append(ToolCall(
                id=slot["id"] or f"call_{idx}",
                name=name,
                arguments=args,
                parse_error=parse_error,
            ))

        return ChatResult(
            text=strip_think("".join(text_parts)),
            model=ModelRef("groq", model_id),
            usage=Usage(
                prompt_tokens=_attr(usage, "prompt_tokens", 0) or 0,
                completion_tokens=_attr(usage, "completion_tokens", 0) or 0,
                total_tokens=_attr(usage, "total_tokens", 0) or 0,
            ),
            finish_reason=finish,
            tool_calls=tool_calls,
            grounding=Grounding(sources=list(sources.values())) if sources else None,
        )

    async def list_models(self) -> list[str]:
        try:
            page = await self._get_client().models.list()
        except Exception as exc:
            raise classify(exc, model=None) from exc
        return [mid for m in (_attr(page, "data") or []) if (mid := _attr(m, "id"))]
