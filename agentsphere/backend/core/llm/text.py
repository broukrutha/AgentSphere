"""Text helpers shared by providers: hiding <think> blocks from reasoning
models, both in finished text and while it streams."""
from __future__ import annotations

import re

_OPEN, _CLOSE = "<think>", "</think>"
_THINK_RE = re.compile(r"<think>.*?(?:</think>\s*|$)", re.DOTALL | re.IGNORECASE)


def strip_think(text: str) -> str:
    """Remove <think>...</think> blocks (and an unclosed trailing one)."""
    if not text or "<think" not in text.lower():
        return text or ""
    return _THINK_RE.sub("", text).lstrip()


class ThinkFilter:
    """Streaming version of strip_think. Tags may be split across chunks, so a
    short tail that could be the start of a tag is held back until the next
    chunk shows whether it is one."""

    def __init__(self) -> None:
        self._inside = False
        self._pending = ""
        self._started = False

    def feed(self, chunk: str) -> str:
        text = self._pending + (chunk or "")
        self._pending = ""
        out: list[str] = []
        while text:
            if self._inside:
                idx = text.lower().find(_CLOSE)
                if idx == -1:
                    self._pending = _partial_tail(text, _CLOSE)
                    return "".join(out)
                text = text[idx + len(_CLOSE):].lstrip() if not out else text[idx + len(_CLOSE):]
                self._inside = False
                continue
            idx = text.lower().find(_OPEN)
            if idx == -1:
                tail = _partial_tail(text, _OPEN)
                emit = text[: len(text) - len(tail)]
                self._pending = tail
                out.append(emit)
                break
            out.append(text[:idx])
            text = text[idx + len(_OPEN):]
            self._inside = True
        result = "".join(out)
        if not self._started:
            result = result.lstrip()
            self._started = bool(result)
        return result

    def flush(self) -> str:
        rest, self._pending = self._pending, ""
        return "" if self._inside else rest


def _partial_tail(text: str, tag: str) -> str:
    """Longest suffix of `text` that is a proper prefix of `tag`."""
    lowered = text.lower()
    for size in range(min(len(tag) - 1, len(text)), 0, -1):
        if tag.startswith(lowered[-size:]):
            return text[-size:]
    return ""
