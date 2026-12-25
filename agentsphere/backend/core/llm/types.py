"""Provider-neutral request, result and error types for the LLM layer."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

DeltaFn = Callable[[str], Awaitable[None]]
EventFn = Callable[[dict], Awaitable[None]]


@dataclass(frozen=True)
class ModelRef:
    """A concrete model on a concrete provider, e.g. groq:llama-3.3-70b-versatile."""

    provider: str
    id: str

    def __str__(self) -> str:
        return f"{self.provider}:{self.id}"


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict
    parse_error: Optional[str] = None


@dataclass
class Usage:
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0

    def __post_init__(self) -> None:
        self.prompt_tokens = max(0, int(self.prompt_tokens or 0))
        self.completion_tokens = max(0, int(self.completion_tokens or 0))
        self.total_tokens = max(0, int(self.total_tokens or 0))
        if self.total_tokens == 0 and (self.prompt_tokens + self.completion_tokens) > 0:
            self.total_tokens = self.prompt_tokens + self.completion_tokens


@dataclass
class Source:
    title: str
    url: str
    domain: str = ""

    def as_dict(self) -> dict:
        return {"title": self.title, "url": self.url, "domain": self.domain}


@dataclass
class Grounding:
    """Web evidence behind an answer.

    `supports` holds (end_byte, [source indexes]) pairs: the answer text up to
    `end_byte` (UTF-8 bytes) is backed by those sources. Gemini reports these
    precisely; other providers may only fill `sources`.
    """

    queries: list[str] = field(default_factory=list)
    sources: list[Source] = field(default_factory=list)
    supports: list[tuple[int, list[int]]] = field(default_factory=list)


@dataclass
class ChatRequest:
    """One chat completion. `messages` use the familiar role/content shape:
    system, user, assistant (optionally with tool_calls) and tool."""

    messages: list[dict]
    temperature: float = 0.3
    max_tokens: int = 2048
    json_mode: bool = False
    tools: Optional[list[dict]] = None      # function specs: {"type":"function","function":{...}}
    web_search: bool = False                # provider-native web search (Gemini grounding)


@dataclass
class ChatResult:
    text: str
    model: ModelRef
    usage: Usage = field(default_factory=Usage)
    finish_reason: Optional[str] = None
    tool_calls: list[ToolCall] = field(default_factory=list)
    grounding: Optional[Grounding] = None
    # Raw provider message parts, needed to continue a tool conversation on
    # the same provider (Gemini thought signatures). Never sent elsewhere.
    raw_parts: Any = None
    attempts: list[str] = field(default_factory=list)
    latency_ms: int = 0

    @property
    def truncated(self) -> bool:
        return (self.finish_reason or "").lower() in {"length", "max_tokens"}


# Error kinds. Retryable kinds are retried on the same model, then the next
# model in the fallback chain is tried. Everything else moves straight on.
RETRYABLE = {"rate_limit", "timeout", "unavailable"}


class LLMError(Exception):
    """A provider could not serve a request.

    kind: auth | no_key | rate_limit | timeout | unavailable | model_missing |
          unsupported_thinking | unsupported_tools | unsupported_json |
          unsupported_search | bad_request | error
    """

    def __init__(self, message: str, *, kind: str = "error", status: Optional[int] = None,
                 retry_after: Optional[float] = None, model: Optional[str] = None):
        super().__init__(message)
        self.kind = kind
        self.status = status
        self.retry_after = retry_after
        self.model = model

    @property
    def retryable(self) -> bool:
        return self.kind in RETRYABLE

    def short(self) -> str:
        text = str(self).strip().splitlines()[0] if str(self).strip() else self.kind
        return text[:240]
