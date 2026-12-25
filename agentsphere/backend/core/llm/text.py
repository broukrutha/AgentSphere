"""Text helpers shared by providers: hiding <think> blocks from reasoning
models, both in finished text and while it streams."""
from __future__ import annotations

import re

_OPEN, _CLOSE = "<think>", "</think>"
_OPEN_RE = re.compile(r"<think>", re.IGNORECASE | re.ASCII)
_CLOSE_RE = re.compile(r"</think>", re.IGNORECASE | re.ASCII)
_THINK_RE = re.compile(r"<think>.*?(?:</think>\s*|$)", re.DOTALL | re.IGNORECASE | re.ASCII)


def strip_think(text: str) -> str:
    """Remove <think>...</think> blocks (and an unclosed trailing one)."""
    if not text or not _OPEN_RE.search(text):
        return text or ""
    return _THINK_RE.sub("", text).lstrip()


class ThinkFilter:
    """Streaming version of strip_think. Tags may be split across chunks, so a
    short tail that could be the start of a tag is held back until the next
    chunk shows whether it is one."""

    def __init__(self) -> None:
        self._inside = False
        self._pending = ""
        self._strip_ws = False

    def feed(self, chunk: str) -> str:
        text = self._pending + (chunk or "")
        self._pending = ""
        out: list[str] = []
        while text:
            if self._inside:
                match = _CLOSE_RE.search(text)
                if match is None:
                    self._pending = _partial_tail(text, _CLOSE)
                    return "".join(out)
                text = text[match.end():]
                self._inside = False
                self._strip_ws = True
                continue
            if self._strip_ws:
                text = text.lstrip()
                if not text:
                    break
                self._strip_ws = False
            match = _OPEN_RE.search(text)
            if match is None:
                tail = _partial_tail(text, _OPEN)
                emit = text[: len(text) - len(tail)]
                self._pending = tail
                if emit:
                    out.append(emit)
                break
            if match.start() > 0:
                out.append(text[:match.start()])
            text = text[match.end():]
            self._inside = True
        return "".join(out)

    def flush(self) -> str:
        rest, self._pending = self._pending, ""
        if self._inside:
            return ""
        if self._strip_ws:
            rest = rest.lstrip()
            if rest:
                self._strip_ws = False
        return rest


def _partial_tail(text: str, tag: str) -> str:
    """Longest ASCII suffix of `text` that is a proper prefix of `tag`."""
    for size in range(min(len(tag) - 1, len(text)), 0, -1):
        suffix = text[-size:]
        if suffix.isascii() and tag.startswith(suffix.lower()):
            return suffix
    return ""
