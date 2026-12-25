"""Provider check: `python check_llm.py`.

For every provider that has a key (GROQ_API_KEY, GEMINI_API_KEY) this lists
the chat models the key can use, sends a one-word prompt to the fast and
strong tier models, and runs one Google-grounded search. It touches no
database, so it is safe to run before the backend is set up.
"""
import asyncio
import time

from dotenv import load_dotenv

load_dotenv()

from core.llm import (  # noqa: E402
    ChatRequest,
    LLMError,
    chat,
    configured_providers,
    get_provider,
    provider_status,
    tier_model,
)
from core.research import _search_gemini, _search_groq, search_backends  # noqa: E402


def _line(ok: bool, label: str, detail: str) -> bool:
    print(f"{'OK  ' if ok else 'FAIL'} {label:<28} {detail}")
    return ok


async def _ping(provider: str, tier: str) -> bool:
    ref = tier_model(provider, tier)
    started = time.perf_counter()
    try:
        result = await chat(
            ChatRequest(
                messages=[{"role": "user", "content": "Reply with the single word: ready"}],
                max_tokens=20,
                temperature=0.0,
            ),
            ref,
            fallback=False,
        )
        ms = int((time.perf_counter() - started) * 1000)
        return _line(True, f"{provider} {tier}", f"{ref.id} -> {result.text.strip()[:40]!r} in {ms} ms")
    except LLMError as exc:
        return _line(False, f"{provider} {tier}", f"{ref.id} -> {exc.short()}")


async def _search(backend: str) -> bool:
    started = time.perf_counter()
    try:
        search = _search_gemini if backend == "gemini" else _search_groq
        text, sources, _supports, _tokens = await search("Latest stable Python release")
        ms = int((time.perf_counter() - started) * 1000)
        if not text:
            return _line(False, f"{backend} grounded search", f"empty response in {ms} ms")
        if not sources:
            return _line(False, f"{backend} grounded search", f"0 sources returned (warning) in {ms} ms")
        return _line(True, f"{backend} grounded search", f"{len(sources)} sources in {ms} ms")
    except LLMError as exc:
        return _line(False, f"{backend} grounded search", exc.short())


async def main() -> int:
    providers = configured_providers()
    if not providers:
        print("No provider key found. Set GROQ_API_KEY and/or GEMINI_API_KEY in backend/.env.")
        return 1
    failures = 0
    for name, info in provider_status().items():
        state = "key found" if info["configured"] else f"no key ({info['key_env']})"
        print(f"{name:<7} {state:<28} fast={info['fast']} strong={info['strong']}")
    print()
    for provider in providers:
        try:
            models = sorted(await get_provider(provider).list_models())
            if not _line(True, f"{provider} models", f"{len(models)} available, e.g. {', '.join(models[:6])}"):
                failures += 1
        except LLMError as exc:
            _line(False, f"{provider} models", exc.short())
            failures += 1
        for tier in ("fast", "strong"):
            if not await _ping(provider, tier):
                failures += 1
    for backend in search_backends():
        if not await _search(backend):
            failures += 1
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
