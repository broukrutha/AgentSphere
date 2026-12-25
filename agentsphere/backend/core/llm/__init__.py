"""AgentSphere's LLM layer: Groq and Gemini, streamed, with automatic failover.

    from core.llm import chat, ChatRequest
    result = await chat(ChatRequest(messages=[...]), "groq:llama-3.3-70b-versatile",
                        on_delta=print_chunk)
"""
from core.llm.models import (
    PROVIDERS,
    configured_providers,
    default_fast,
    default_strong,
    fallback_chain,
    gemini_strong,
    has_key,
    is_legacy_openai_model,
    normalize_model,
    orchestrator_model,
    override,
    parse_model,
    provider_status,
    resolve,
    search_model,
    tier_model,
    tier_of,
)
from core.llm.router import chat, close_all, get_provider, reset, set_provider
from core.llm.types import (
    ChatRequest,
    ChatResult,
    Grounding,
    LLMError,
    ModelRef,
    Source,
    ToolCall,
    Usage,
)

__all__ = [
    "PROVIDERS", "ChatRequest", "ChatResult", "Grounding", "LLMError", "ModelRef", "Source",
    "ToolCall", "Usage", "chat", "close_all", "configured_providers", "default_fast", "default_strong",
    "fallback_chain", "gemini_strong", "get_provider", "has_key", "is_legacy_openai_model",
    "normalize_model", "orchestrator_model", "override", "parse_model", "provider_status", "reset", "resolve",
    "search_model", "set_provider", "tier_model", "tier_of",
]
