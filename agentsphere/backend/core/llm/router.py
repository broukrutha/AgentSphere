"""One entry point for every model call: `chat()`.

It streams from the chosen model and, when that model fails, retries
transient errors with backoff and then falls through to the next model in
the chain (same tier on the other provider). A stall is detected with a
first-chunk and an idle timeout instead of waiting for a long total timeout.
Calls per provider are capped so a parallel batch cannot trip rate limits.
"""
from __future__ import annotations

import asyncio
import inspect
import math
import os
import random
import time
from typing import Optional, Union

from core.llm import gemini_provider, models
from core.llm.gemini_provider import GeminiProvider
from core.llm.groq_provider import GroqProvider
from core.llm.types import ChatRequest, ChatResult, DeltaFn, EventFn, LLMError, ModelRef

_MODEL_LIST_TTL = 300.0
_providers: dict[str, object] = {}
_semaphores: dict[str, asyncio.Semaphore] = {}
_semaphore_loops: dict[str, object] = {}
_substitutes: dict[str, ModelRef] = {}
_model_lists: dict[str, list[str]] = {}
_model_list_times: dict[str, float] = {}
_model_list_locks: dict[str, asyncio.Lock] = {}
_model_list_lock_loops: dict[str, object] = {}


def _env_float(name: str, default: float, *, positive: bool = True) -> float:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(value):
        return default
    if positive and value <= 0:
        return default
    return value


def _env_int(name: str, default: int, *, minimum: int = 0) -> int:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value if value >= minimum else default


def get_provider(name: str):
    if name not in _providers:
        if name == "groq":
            _providers[name] = GroqProvider()
        elif name == "gemini":
            _providers[name] = GeminiProvider()
        else:
            raise ValueError(f"Unknown LLM provider: {name!r}")
    return _providers[name]


def set_provider(name: str, provider) -> None:
    """Swap a provider (tests use this to inject fakes)."""
    _providers[name] = provider
    prefix = f"{name}:"
    for key in [k for k in _substitutes if k.startswith(prefix)]:
        del _substitutes[key]
    _model_lists.pop(name, None)
    _model_list_times.pop(name, None)


def reset() -> None:
    for p in _providers.values():
        hook = getattr(p, "reset_caches", None)
        if callable(hook):
            hook()
    gemini_provider.reset_caches()
    _providers.clear()
    _semaphores.clear()
    _semaphore_loops.clear()
    _substitutes.clear()
    _model_lists.clear()
    _model_list_times.clear()
    _model_list_locks.clear()
    _model_list_lock_loops.clear()


async def close_all() -> None:
    """Close cached provider HTTP clients cleanly on app shutdown and clear caches."""
    providers = list(_providers.values())
    try:
        for p in providers:
            closer = getattr(p, "aclose", None)
            if callable(closer):
                try:
                    res = closer()
                    if inspect.isawaitable(res):
                        await res
                except Exception:
                    pass
    finally:
        reset()


def _semaphore(provider: str) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    if _semaphore_loops.get(provider) is not loop:
        limit = _env_int(f"{provider.upper()}_MAX_CONCURRENCY", 6, minimum=1)
        _semaphores[provider] = asyncio.Semaphore(limit)
        _semaphore_loops[provider] = loop
    return _semaphores[provider]


def _model_list_lock(provider: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    if _model_list_lock_loops.get(provider) is not loop:
        _model_list_locks[provider] = asyncio.Lock()
        _model_list_lock_loops[provider] = loop
    return _model_list_locks[provider]


def _backoff(attempt: int, retry_after: Optional[float]) -> float:
    if retry_after is not None and math.isfinite(retry_after):
        return min(max(retry_after, 0.2), 10.0)
    exp = min(max(attempt, 0), 10)
    return min(0.6 * (2 ** exp), 6.0) + random.uniform(0, 0.3)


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
            total_remaining = total - (now - start)
            stream_remaining = limit - (now - state["last"])
            remaining = min(stream_remaining, total_remaining)
            if remaining <= 0:
                if total_remaining <= 0:
                    raise LLMError("Model exceeded total timeout.", kind="timeout")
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
            except asyncio.CancelledError:
                cur = asyncio.current_task()
                if cur is not None and hasattr(cur, "cancelling") and cur.cancelling():
                    raise
            except Exception:
                pass


async def _substitute(
    ref: ModelRef,
    *,
    original_ref: Optional[ModelRef] = None,
    exclude: Optional[set[str]] = None,
) -> Optional[ModelRef]:
    provider = get_provider(ref.provider)
    ttl = _env_float("LLM_MODEL_LIST_TTL", _MODEL_LIST_TTL)
    list_timeout = _env_float("LLM_MODEL_LIST_TIMEOUT", 15.0)
    async with _model_list_lock(ref.provider):
        cached = _model_lists.get(ref.provider)
        age = time.monotonic() - _model_list_times.get(ref.provider, 0.0)
        needs_refresh = cached is None or age >= ttl or ref.id in cached
        if needs_refresh:
            try:
                listed = await asyncio.wait_for(provider.list_models(), timeout=list_timeout)
            except asyncio.CancelledError:
                raise
            except Exception:
                return None
            _model_lists[ref.provider] = list(listed)
            _model_list_times[ref.provider] = time.monotonic()
        available = list(_model_lists.get(ref.provider, []))

    excluded_ids = {ref.id}
    if original_ref is not None and original_ref.provider == ref.provider:
        excluded_ids.add(original_ref.id)
    if exclude:
        prefix = f"{ref.provider}:"
        excluded_ids.update(item[len(prefix):] for item in exclude if item.startswith(prefix))
    candidates = [m for m in available if m not in excluded_ids]
    alt = models.pick_substitute(ref, candidates)
    if not alt:
        return None
    sub = ModelRef(ref.provider, alt)
    _substitutes[str(ref)] = sub
    if original_ref is not None and str(original_ref) != str(ref):
        _substitutes[str(original_ref)] = sub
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

    retries = _env_int("LLM_MAX_RETRIES", 1, minimum=0)
    first = _env_float("LLM_FIRST_TOKEN_TIMEOUT", 45.0)
    idle = _env_float("LLM_IDLE_TIMEOUT", 60.0)
    total = _env_float("LLM_REQUEST_TIMEOUT", 180.0)
    attempts: list[str] = []
    last_error: Optional[LLMError] = None
    started = time.perf_counter()
    deadline = started + total
    req_now = req
    seen_refs: set[str] = set()
    announced: set[str] = set()
    emitted_fallback = False

    for raw_ref in chain:
        orig_ref = raw_ref
        ref = _substitutes.get(str(raw_ref), raw_ref)
        if str(ref) in seen_refs:
            continue
        seen_refs.add(str(raw_ref))
        seen_refs.add(str(ref))
        if time.perf_counter() >= deadline:
            last_error = last_error or LLMError("Model exceeded total timeout.", kind="timeout", model=str(ref))
            attempts.append(f"{ref}: timeout")
            break
        substituted = False
        if emitted_fallback and on_event:
            await on_event({"kind": "fallback", "model": str(ref), "provider": ref.provider,
                            "reason": last_error.kind if last_error else "error"})
        emitted_fallback = True
        attempt = 0
        while True:
            remaining_total = deadline - time.perf_counter()
            if remaining_total <= 0:
                last_error = last_error or LLMError("Model exceeded total timeout.", kind="timeout", model=str(ref))
                attempts.append(f"{ref}: timeout")
                break
            emitted = False

            async def guarded(text: str) -> None:
                nonlocal emitted
                emitted = True
                if on_delta:
                    await on_delta(text)

            if on_event and not substituted and str(ref) not in announced:
                announced.add(str(ref))
                await on_event({"kind": "model", "model": str(ref), "provider": ref.provider})
            provider = get_provider(ref.provider)
            accepts_on_event = "on_event" in inspect.signature(provider.stream).parameters
            try:
                sem = _semaphore(ref.provider)
                acquired = False
                try:
                    await asyncio.wait_for(sem.acquire(), timeout=max(0.001, remaining_total))
                    acquired = True
                    remaining_total = deadline - time.perf_counter()
                    if remaining_total <= 0:
                        raise LLMError("Model exceeded total timeout.", kind="timeout", model=str(ref))
                    stream_fn = (
                        (lambda beat, ref=ref, rq=req_now: provider.stream(ref.id, rq, guarded, beat, on_event=on_event))
                        if (accepts_on_event and on_event is not None)
                        else (lambda beat, ref=ref, rq=req_now: provider.stream(ref.id, rq, guarded, beat))
                    )
                    result: ChatResult = await _watchdog(
                        stream_fn,
                        first=first, idle=idle, total=remaining_total,
                    )
                except asyncio.TimeoutError as exc:
                    raise LLMError(
                        "Timed out waiting for provider concurrency slot.",
                        kind="timeout", model=str(ref),
                    ) from exc
                finally:
                    if acquired:
                        sem.release()
                result.attempts = attempts
                result.latency_ms = int((time.perf_counter() - started) * 1000)
                return result
            except LLMError as exc:
                last_error = exc
                attempts.append(f"{ref}: {exc.kind}")
                if emitted and on_event:
                    await on_event({"kind": "reset", "reason": exc.kind, "model": str(ref)})
                if exc.kind == "model_missing" and not substituted:
                    alt = await _substitute(ref, original_ref=orig_ref, exclude=seen_refs)
                    if alt and str(alt) not in seen_refs:
                        ref, substituted, attempt = alt, True, 0
                        req_now = req
                        seen_refs.add(str(ref))
                        announced.add(str(ref))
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
                    if on_event:
                        if exc.kind == "unsupported_tools":
                            await on_event({"kind": "notice",
                                            "label": f"{ref} cannot call tools; answering without them."})
                        else:
                            await on_event({"kind": "notice",
                                            "label": f"{ref} does not support JSON mode; answering without it."})
                    continue
                if exc.retryable and attempt < retries:
                    delay = _backoff(attempt, exc.retry_after)
                    if time.perf_counter() + delay >= deadline:
                        break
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
                if emitted and on_event:
                    await on_event({"kind": "reset", "reason": "error", "model": str(ref)})
                last_error = LLMError(str(exc) or type(exc).__name__, kind="error", model=str(ref))
                attempts.append(f"{ref}: error")
                break
        req_now = req  # the next model starts from the original request
        if time.perf_counter() >= deadline:
            break

    detail = "; ".join(attempts)
    message = last_error.short() if last_error else "unknown error"
    raise LLMError(f"Every model failed ({detail}). Last error: {message}",
                   kind=last_error.kind if last_error else "error", model=str(primary))
