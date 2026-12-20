"""Groq provider (official `groq` SDK, streamed chat completions)."""
from __future__ import annotations

import json
import os
from typing import Any, Callable, Optional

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
    host = url.split("//", 1)[-1].split("/", 1)[0]
    return host.removeprefix("www.")


def classify(exc: Exception, model: str = "") -> LLMError:
    """Map a Groq SDK (or httpx) exception to an LLMError kind."""
    if isinstance(exc, LLMError):
        return exc
    status = _attr(exc, "status_code")
    text = str(exc)
    low = text.lower()
    name = type(exc).__name__
    retry_after = None
    response = _attr(exc, "response")
    headers = _attr(response, "headers") or {}
    try:
        raw = headers.get("retry-after") if hasattr(headers, "get") else None
        retry_after = float(raw) if raw else None
    except (TypeError, ValueError):
        retry_after = None

    if name in {"APITimeoutError", "TimeoutException", "ReadTimeout", "TimeoutError"}:
        kind = "timeout"
    elif name in {"APIConnectionError", "ConnectError", "RemoteProtocolError"}:
        kind = "unavailable"
    elif status == 429 or name == "RateLimitError":
        kind = "rate_limit"
    elif status in (401, 403) or name in {"AuthenticationError", "PermissionDeniedError"}:
        kind = "auth"
    elif status == 404 or "model_not_found" in low or ("model" in low and "does not exist" in low):
        kind = "model_missing"
    elif status is not None and status >= 500:
        kind = "unavailable"
    elif status in (400, 413, 422):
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
            msg["tool_calls"] = [
                {"id": tc["id"], "type": "function",
                 "function": {"name": tc["function"]["name"],
                              "arguments": tc["function"]["arguments"]
                              if isinstance(tc["function"]["arguments"], str)
                              else json.dumps(tc["function"]["arguments"])}}
                for tc in msg["tool_calls"]
            ]
        out.append(msg)
    return out


class GroqProvider:
    name = "groq"

    def __init__(self, client_factory: Optional[Callable[[], Any]] = None):
        self._client = None
        self._factory = client_factory

    def _get_client(self):
        if self._client is None:
            if self._factory is not None:
                self._client = self._factory()
            else:
                key = key_for("groq")
                if not key:
                    raise LLMError("GROQ_API_KEY is not set.", kind="no_key")
                from groq import AsyncGroq  # imported lazily: optional at import time

                self._client = AsyncGroq(
                    api_key=key,
                    base_url=os.getenv("GROQ_BASE_URL") or None,
                    max_retries=0,          # the router owns retries and fallback
                    timeout=float(os.getenv("LLM_REQUEST_TIMEOUT", "180")),
                )
        return self._client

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
        try:
            stream = await self._get_client().chat.completions.create(**kwargs)
            text_parts: list[str] = []
            calls: dict[int, dict] = {}
            sources: dict[str, Source] = {}
            finish = None
            usage = None
            think = ThinkFilter()
            async for chunk in stream:
                if heartbeat:
                    heartbeat()
                for choice in _attr(chunk, "choices") or []:
                    delta = _attr(choice, "delta")
                    content = _attr(delta, "content")
                    if content:
                        text_parts.append(content)
                        visible = think.feed(content)
                        if visible and on_delta:
                            await on_delta(visible)
                    for tc in _attr(delta, "tool_calls") or []:
                        slot = calls.setdefault(_attr(tc, "index", len(calls)), {"id": "", "name": "", "args": ""})
                        if _attr(tc, "id"):
                            slot["id"] = _attr(tc, "id")
                        fn = _attr(tc, "function")
                        if _attr(fn, "name"):
                            slot["name"] += _attr(fn, "name")
                        if _attr(fn, "arguments"):
                            slot["args"] += _attr(fn, "arguments")
                    for tool in _attr(delta, "executed_tools") or []:
                        results = _attr(_attr(tool, "search_results"), "results") or []
                        for r in results:
                            url = _attr(r, "url")
                            if url and url not in sources:
                                sources[url] = Source(title=_attr(r, "title") or _domain(url), url=url, domain=_domain(url))
                    if _attr(choice, "finish_reason"):
                        finish = _attr(choice, "finish_reason")
                usage = _attr(chunk, "usage") or _attr(_attr(chunk, "x_groq"), "usage") or usage
            tail = think.flush()
            if tail and on_delta:
                await on_delta(tail)
        except LLMError:
            raise
        except Exception as exc:  # SDK, network and validation errors
            raise classify(exc, model_id) from exc

        tool_calls = []
        for idx in sorted(calls):
            slot = calls[idx]
            try:
                args = json.loads(slot["args"]) if slot["args"].strip() else {}
            except json.JSONDecodeError:
                args = {}
            tool_calls.append(ToolCall(id=slot["id"] or f"call_{idx}", name=slot["name"],
                                       arguments=args if isinstance(args, dict) else {}))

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
            raise classify(exc) from exc
        return [m.id for m in _attr(page, "data") or []]
