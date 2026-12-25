"""Model ids, provider keys, tiers and fallback chains.

Every model is written `provider:id`:

    groq:llama-3.3-70b-versatile        gemini:gemini-flash-latest

Bare ids are accepted when the provider is obvious (``gemini-2.5-flash``,
``llama-3.1-8b-instant``). Two tiers exist per provider: *fast* (planning
helpers, small edits) and *strong* (real work). When a model fails, the same
tier on the other provider is tried, so one key is enough to run everything
and two keys give automatic failover.
"""
from __future__ import annotations

import os
import re
from typing import Optional

from core.llm.types import ModelRef

PROVIDERS = ("groq", "gemini")

KEY_ENV = {
    "groq": ("GROQ_API_KEY",),
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
}

# Built-in tier defaults. Gemini uses Google's moving "-latest" aliases so a
# fresh install keeps working as model generations are retired; pin an exact
# id (e.g. gemini-2.5-flash) with the env vars below if you prefer.
_TIER_DEFAULTS = {
    ("groq", "fast"): "llama-3.1-8b-instant",
    ("groq", "strong"): "llama-3.3-70b-versatile",
    ("gemini", "fast"): "gemini-flash-lite-latest",
    ("gemini", "strong"): "gemini-flash-latest",
}
_TIER_ENV = {
    ("groq", "fast"): "GROQ_FAST_MODEL",
    ("groq", "strong"): "GROQ_STRONG_MODEL",
    ("gemini", "fast"): "GEMINI_FAST_MODEL",
    ("gemini", "strong"): "GEMINI_STRONG_MODEL",
}

# Bare ids recognised as Groq-hosted models.
_GROQ_PREFIXES = (
    "llama", "meta-llama/", "qwen/", "qwen-", "moonshotai/", "groq/", "compound",
    "deepseek", "mistral", "allam", "openai/", "gemma2",
)
_FAST_HINT_RE = re.compile(r"(?:^|[^a-z0-9])(?:8b|instant|lite|mini|nano|small)(?:$|[^a-z0-9])")
_EIGHT_B_RE = re.compile(r"(?:^|[^a-z0-9])8b(?:$|[^a-z0-9])")
_EXP_RE = re.compile(r"(?:^|[^a-z0-9])(?:exp|experimental)(?:$|[^a-z0-9])")
_MODELS_PREFIX_RE = re.compile(r"^models/", re.IGNORECASE)


def key_for(provider: str) -> Optional[str]:
    for name in KEY_ENV.get(provider, ()):
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    return None


def has_key(provider: str) -> bool:
    return key_for(provider) is not None


def configured_providers() -> list[str]:
    return [p for p in PROVIDERS if has_key(p)]


def parse_model(value: Optional[str]) -> Optional[ModelRef]:
    """`provider:id` or an unambiguous bare id -> ModelRef, else None."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    head, sep, rest = text.partition(":")
    if sep:
        provider = head.strip().lower()
        model_id = rest.strip()
        if provider == "google":
            provider = "gemini"
        if provider in PROVIDERS and model_id:
            if provider == "gemini":
                model_id = _MODELS_PREFIX_RE.sub("", model_id).strip()
                if not model_id:
                    return None
            return ModelRef(provider, model_id)
        return None
    lowered = text.lower()
    if lowered.startswith(("gemini", "models/gemini", "learnlm")):
        model_id = _MODELS_PREFIX_RE.sub("", text).strip()
        if not model_id:
            return None
        return ModelRef("gemini", model_id)
    if lowered.startswith(_GROQ_PREFIXES):
        return ModelRef("groq", text)
    return None


def normalize_model(value: Optional[str]) -> Optional[str]:
    """Canonical 'provider:id' string, or None when the value is not a Groq or
    Gemini model. Used by the API to reject unsupported providers."""
    ref = parse_model(value)
    if not ref or is_legacy_openai_model(ref):
        return None
    return str(ref)


def is_legacy_openai_model(ref: Optional[ModelRef]) -> bool:
    """OpenAI's open-weight gpt-oss models were the old Groq defaults. They are
    migrated to the Llama/Gemini tiers so nothing depends on OpenAI."""
    return bool(ref and ref.provider == "groq" and ref.id.lower().startswith("openai/"))


def tier_model(provider: str, tier: str) -> ModelRef:
    raw = (os.getenv(_TIER_ENV[(provider, tier)]) or "").strip()
    ref = parse_model(raw) if raw else None
    if ref is None or ref.provider != provider or not ref.id or is_legacy_openai_model(ref):
        return ModelRef(provider, _TIER_DEFAULTS[(provider, tier)])
    return ref


def tier_of(ref: ModelRef) -> str:
    for tier in ("fast", "strong"):
        if tier_model(ref.provider, tier).id == ref.id:
            return tier
    # "gemini" itself contains "mini", so look at the rest of the id only.
    lowered = ref.id.lower().replace("gemini", "")
    return "fast" if _FAST_HINT_RE.search(lowered) else "strong"


def _env_model(name: str, fallback: ModelRef) -> ModelRef:
    ref = parse_model(os.getenv(name))
    if ref is None or is_legacy_openai_model(ref):
        return fallback
    return ref


def default_fast() -> ModelRef:
    return _env_model("DEFAULT_FAST_MODEL", tier_model("groq", "fast"))


def default_strong() -> ModelRef:
    return _env_model("DEFAULT_STRONG_MODEL", tier_model("groq", "strong"))


def gemini_strong() -> ModelRef:
    return tier_model("gemini", "strong")


def search_model() -> ModelRef:
    """Model used for live, grounded web search (Gemini + Google Search)."""
    return _env_model("SEARCH_MODEL", gemini_strong())


def orchestrator_model() -> ModelRef:
    return _env_model("ORCHESTRATOR_MODEL", default_strong())


def override() -> Optional[ModelRef]:
    """MODEL_OVERRIDE forces one model for every call (GROQ_MODEL_OVERRIDE is
    still read for older .env files)."""
    for name in ("MODEL_OVERRIDE", "GROQ_MODEL_OVERRIDE"):
        ref = parse_model(os.getenv(name))
        if ref and not is_legacy_openai_model(ref):
            return ref
    return None


_MAX_WARNED = 256
_warned: set[str] = set()


def _warn_once(key: str, message: str) -> None:
    if key in _warned or len(_warned) >= _MAX_WARNED:
        return
    _warned.add(key)
    print(f"Warning: {message}")


def resolve(value) -> ModelRef:
    """Turn whatever is stored (registry row, env, constant) into a ModelRef."""
    forced = override()
    if forced:
        return forced
    if isinstance(value, ModelRef):
        ref = value
    else:
        ref = parse_model(value)
    if ref is None:
        if value:
            _warn_once(str(value), f"model {value!r} is not a Groq or Gemini model; using {default_strong()}.")
        return default_strong()
    if is_legacy_openai_model(ref):
        replacement = default_strong()
        _warn_once(str(ref), f"{ref} is an OpenAI model; using {replacement} instead.")
        return replacement
    return ref


def _env_fallbacks() -> list[ModelRef]:
    raw = os.getenv("LLM_FALLBACK_MODELS", "")
    return [
        ref for ref in (parse_model(p) for p in raw.split(","))
        if ref and not is_legacy_openai_model(ref)
    ]


def fallback_chain(primary: ModelRef) -> list[ModelRef]:
    """Primary first, then the same tier on the other provider, then any
    LLM_FALLBACK_MODELS. Only providers with a key are kept."""
    chain = [primary]
    if os.getenv("LLM_FALLBACK", "true").strip().lower() not in {"0", "false", "no", "off"}:
        tier = tier_of(primary)
        for provider in PROVIDERS:
            if provider != primary.provider:
                chain.append(tier_model(provider, tier))
        chain.extend(_env_fallbacks())
    seen: set[str] = set()
    out = []
    for ref in chain:
        if str(ref) not in seen and has_key(ref.provider):
            seen.add(str(ref))
            out.append(ref)
    return out


def provider_status() -> dict:
    return {
        p: {
            "configured": has_key(p),
            "key_env": KEY_ENV[p][0],
            "fast": str(tier_model(p, "fast")),
            "strong": str(tier_model(p, "strong")),
        }
        for p in PROVIDERS
    }


_VERSION_RE = re.compile(r"(\d+(?:\.\d+)?)")
_NOT_CHAT_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"whisper|guard|tts|orpheus|embed(?:ding|dings)?|playai|image|imagen|live|"
    r"audio|native-audio|computer-use|robotics|aqa|veo|prompt-guard|safeguard"
    r")(?:$|[^a-z0-9])",
    re.IGNORECASE,
)
_GROQ_PREFERENCE = {
    "strong": ("llama-3.3-70b-versatile", "meta-llama/llama-4-maverick-17b-128e-instruct",
               "moonshotai/kimi-k2-instruct", "qwen/qwen3-32b", "meta-llama/llama-4-scout-17b-16e-instruct"),
    "fast": ("llama-3.1-8b-instant", "meta-llama/llama-4-scout-17b-16e-instruct", "llama-3.3-70b-versatile"),
}


def _version(model_id: str) -> float:
    match = _VERSION_RE.search(model_id.split("/")[-1])
    try:
        return float(match.group(1)) if match else 0.0
    except ValueError:
        return 0.0


def pick_substitute(missing: ModelRef, available: list[str]) -> Optional[str]:
    """Best available chat model to stand in for one the key cannot use."""
    usable = [m for m in available if m != missing.id and not _NOT_CHAT_RE.search(m)]
    if not usable:
        return None
    if missing.provider == "groq":
        usable = [m for m in usable if not m.lower().startswith("openai/")] or usable
        for preferred in _GROQ_PREFERENCE[tier_of(missing)]:
            if preferred in usable:
                return preferred
        return usable[0]
    # Gemini: same family (flash-lite / flash / pro), newest stable version first.
    lowered = missing.id.lower()
    missing_8b = bool(_EIGHT_B_RE.search(lowered))
    family = "flash-lite" if "lite" in lowered else "flash" if "flash" in lowered else "pro" if "pro" in lowered else "flash"
    gemini = [m for m in usable if m.lower().startswith("gemini")]

    def in_family(m: str) -> bool:
        low = m.lower()
        if family == "flash":
            return "flash" in low and "lite" not in low
        return family in low

    def sort_key(m: str) -> tuple:
        low = m.lower()
        is_8b = bool(_EIGHT_B_RE.search(low))
        size_match = is_8b if missing_8b else not is_8b
        stable = "preview" not in low and not _EXP_RE.search(low)
        return (size_match, _version(m), stable, "latest" in low)

    candidates = [m for m in gemini if in_family(m)] or gemini or usable
    candidates.sort(key=sort_key, reverse=True)
    return candidates[0]
