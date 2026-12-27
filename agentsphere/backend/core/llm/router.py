"""One entry point for every model call: `chat()`.

It streams from the chosen model and, when that model fails, retries
transient errors with backoff and then falls through to the next model in
the chain (same tier on the other provider). A stall is detected with a
first-chunk and an idle timeout instead of waiting for a long total timeout.
Calls per provider are capped so a parallel batch cannot trip rate limits.
"""
from __future__ import annotations

import asyncio
import os
import random
import time
from typing import Optional, Union

from core.llm import models
from core.llm.gemini_provider import GeminiProvider
from core.llm.groq_provider import GroqProvider
from core.llm.types import ChatRequest, ChatResult, DeltaFn, EventFn, LLMError, ModelRef

_providers: dict[str, object] = {}
_semaphores: dict[str, asyncio.Semaphore] = {}
_semaphore_loops: dict[str, object] = {}
_substitutes: dict[str, ModelRef] = {}
_model_lists: dict[str, list[str]] = {}


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, default))
    except (TypeError, ValueError):
        return default


def get_provider(name: str):
    if name not in _providers:
        _providers[name] = GroqProvider() if name == "groq" else GeminiProvider()
    return _providers[name]


def set_provider(name: str, provider) -> None:
    """Swap a provider (tests use this to inject fakes)."""
    _providers[name] = provider
    _model_lists.pop(name, None)


def reset() -> None:
    _providers.clear()
    _semaphores.clear()
    _semaphore_loops.clear()
    _substitutes.clear()
    _model_lists.clear()


def _semaphore(provider: str) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    if _semaphore_loops.get(provider) is not loop:
        limit = int(_env_float(f"{provider.upper()}_MAX_CONCURRENCY", 6))
        _semaphores[provider] = asyncio.Semaphore(max(1, limit))
        _semaphore_loops[provider] = loop
    return _semaphores[provider]


def _backoff(attempt: int, retry_after: Optional[float]) -> float:
    if retry_after:
        return min(max(retry_after, 0.2), 10.0)
    return min(0.6 * (2 ** attempt), 6.0) + random.uniform(0, 0.3)


async def _watchdog(fn, *, first: float, idle: float, total: float):
    """Run fn(heartbeat) and cancel it if no chunk arrives within `first`
    seconds, if it goes quiet for `idle` seconds, or exceeds `total`."""
    loop = asyncio.get_running_loop()
    start = loop.time()
    state = {"last": start, "seen": False}

    def heartbeat() -> None:
        state["last"] = loop.time()
        state["seen"] = True

    task = asyncio.ensure_future(fn(heartbeat))
    try:
        while True:
            now = loop.time()
            limit = idle if state["seen"] else first
            remaining = min(limit - (now - state["last"]), total - (now - start))
            if remaining <= 0:
                what = "went quiet" if state["seen"] else "did not start streaming"
                raise LLMError(f"Model {what} in time.", kind="timeout")
            # Re-check often: a heartbeat switches the limit from `first` to `idle`.
            done, _ = await asyncio.wait({task}, timeout=min(remaining, 0.25))
            if done:
                return task.result()
    finally:
        if not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass


async def _substitute(ref: ModelRef) -> Optional[ModelRef]:
    provider = get_provider(ref.provider)
    if ref.provider not in _model_lists:
        try:
            _model_lists[ref.provider] = await provider.list_models()
        except LLMError:
            return None
    alt = models.pick_substitute(ref, _model_lists[ref.provider])
    if not alt:
        return None
    sub = ModelRef(ref.provider, alt)
    _substitutes[str(ref)] = sub
    print(f"Warning: {ref} is not available to this key; using {sub}. "
          f"Set the model in .env or the Agent Registry to silence this.")
    return sub


async def chat(
    req: ChatRequest,
    model: Union[str, ModelRef, None] = None,
    *,
    on_delta: Optional[DeltaFn] = None,
    on_event: Optional[EventFn] = None,
    fallback: bool = True,
) -> ChatResult:
    """Run one chat request with retries and cross-provider fallback.

    on_delta receives visible text as it streams. on_event receives
    {"kind": "model"|"retry"|"fallback"|"reset", ...} notices so the UI can
    say which model is answering and clear text from an attempt that failed.
    """
    primary = models.resolve(model)
    chain = models.fallback_chain(primary) if fallback else ([primary] if models.has_key(primary.provider) else [])
    if not chain:
        wanted = models.KEY_ENV[primary.provider][0]
        raise LLMError(
            f"No API key for {primary.provider}. Set {wanted} (or another provider's key: "
            "GROQ_API_KEY or GEMINI_API_KEY) in backend/.env.",
            kind="no_key", model=str(primary),
        )

    retries = int(_env_float("LLM_MAX_RETRIES", 1))
    first = _env_float("LLM_FIRST_TOKEN_TIMEOUT", 45)
    idle = _env_float("LLM_IDLE_TIMEOUT", 60)
    total = _env_float("LLM_REQUEST_TIMEOUT", 180)
    attempts: list[str] = []
    kinds: set[str] = set()
    last_error: Optional[LLMError] = None
    started = time.perf_counter()
    req_now = req

    for position, ref in enumerate(chain):
        ref = _substitutes.get(str(ref), ref)
        substituted = False
        if position > 0 and on_event:
            await on_event({"kind": "fallback", "model": str(ref), "provider": ref.provider,
                            "reason": last_error.kind if last_error else "error"})
        attempt = 0
        while True:
            emitted = False

            async def guarded(text: str) -> None:
                nonlocal emitted
                emitted = True
                if on_delta:
                    await on_delta(text)

            if on_event and attempt == 0 and not substituted:
                await on_event({"kind": "model", "model": str(ref), "provider": ref.provider})
            provider = get_provider(ref.provider)
            try:
                async with _semaphore(ref.provider):
                    result: ChatResult = await _watchdog(
                        lambda beat, ref=ref, rq=req_now: provider.stream(ref.id, rq, guarded, beat),
                        first=first, idle=idle, total=total,
                    )
                result.attempts = attempts
                result.latency_ms = int((time.perf_counter() - started) * 1000)
                return result
            except LLMError as exc:
                last_error = exc
                attempts.append(f"{ref}: {exc.kind}")
                kinds.add(exc.kind)
                if emitted and on_event:
                    await on_event({"kind": "reset", "reason": exc.kind, "model": str(ref)})
                if exc.kind == "model_missing" and not substituted:
                    alt = await _substitute(ref)
                    if alt and str(alt) != str(ref):
                        ref, substituted, attempt = alt, True, 0
                        if on_event:
                            await on_event({"kind": "model", "model": str(ref), "provider": ref.provider,
                                            "substituted": True})
                        continue
                if (exc.kind == "unsupported_tools" and req_now.tools) or (
                    exc.kind == "unsupported_json" and req_now.json_mode
                ):
                    # Retry once on this model without the feature it rejected.
                    req_now = ChatRequest(
                        messages=req_now.messages, temperature=req_now.temperature,
                        max_tokens=req_now.max_tokens,
                        json_mode=False if exc.kind == "unsupported_json" else req_now.json_mode,
                        tools=None if exc.kind == "unsupported_tools" else req_now.tools,
                        web_search=req_now.web_search,
                    )
                    if on_event and exc.kind == "unsupported_tools":
                        await on_event({"kind": "notice", "label": f"{ref} cannot call tools; answering without them."})
                    continue
                if exc.retryable and attempt < retries:
                    delay = _backoff(attempt, exc.retry_after)
                    attempt += 1
                    if on_event:
                        await on_event({"kind": "retry", "model": str(ref), "reason": exc.kind,
                                        "delay_ms": int(delay * 1000)})
                    await asyncio.sleep(delay)
                    continue
                break
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # a provider bug must not escape as a bare error
                last_error = LLMError(str(exc) or type(exc).__name__, kind="error", model=str(ref))
                attempts.append(f"{ref}: error")
                kinds.add("error")
                break
        req_now = req  # the next model starts from the original request

    print(f"Every model failed ({'; '.join(attempts)}). Last error: {last_error}")
    raise LLMError(_why(kinds, last_error), kind=last_error.kind if last_error else "error", model=str(primary))


REASONS = {
    "auth": "No model accepted its API key. Check GROQ_API_KEY and GEMINI_API_KEY in backend/.env",
    "rate_limit": "Every model is at its rate limit. Wait a minute, then try again",
    "timeout": "No model answered in time",
    "unavailable": "The models are unavailable right now",
}


def _why(kinds: set[str], last: Optional[LLMError]) -> str:
    """What to tell the reader; which model failed how is in the server's log."""
    if len(kinds) == 1 and kinds <= REASONS.keys():
        return REASONS[next(iter(kinds))]
    return f"No model could answer. The last one said: {last.short()}" if last else "No model could answer"
