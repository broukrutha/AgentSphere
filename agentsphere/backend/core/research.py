"""Grounded deep research, used by the web_researcher agent.

Pipeline (the planner/executor/publisher pattern of open deep-research
agents, kept short for latency):

1. Plan:       a fast model splits the objective into a few search questions.
2. Search:     each question runs in parallel through Gemini with Google
               Search grounding, which returns the pages behind each claim.
               Groq's compound model (built-in web search) is the fallback.
3. Gap check:  a fast model reads the findings and may ask up to two
               follow-up questions (one extra round, RESEARCH_DEPTH=2).
4. Synthesis:  the agent's own model streams the brief, citing sources as
               [n]; a numbered Sources list is appended.

Every step emits progress events (queries, sources as they arrive) so the UI
has something real to show during a long search.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
from dataclasses import dataclass, field
from typing import Optional

from core import events
from core.common import AgentExecutionError, AgentResult, run_with_tools
from core.llm import (
    ChatRequest, LLMError, ModelRef, Source, chat, default_fast, gemini_strong, has_key, search_model,
)


def _int_env(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.getenv(name, default))
    except (TypeError, ValueError):
        value = default
    return max(low, min(high, value))


@dataclass
class Finding:
    query: str
    text: str = ""
    source_ids: list[int] = field(default_factory=list)
    error: Optional[str] = None
    tokens: int = 0


class SourceBook:
    """Deduplicated, numbered sources shared by every search in one run."""

    def __init__(self) -> None:
        self.items: list[Source] = []
        self._by_key: dict[str, int] = {}

    @staticmethod
    def _key(src: Source) -> str:
        # Gemini returns opaque redirect URLs; the same page found twice has
        # different redirects but the same title.
        if "vertexaisearch" in src.url or "grounding-api-redirect" in src.url:
            return f"title:{src.title.strip().lower()}|{src.domain.lower()}"
        return src.url.split("#", 1)[0].rstrip("/").lower()

    def add(self, src: Source) -> int:
        key = self._key(src)
        if key not in self._by_key:
            self.items.append(src)
            self._by_key[key] = len(self.items)
        return self._by_key[key]

    def as_list(self) -> list[dict]:
        return [{"id": i + 1, **s.as_dict()} for i, s in enumerate(self.items)]


def insert_citations(text: str, supports: list[tuple[int, list[int]]], number_for: dict[int, int]) -> str:
    """Insert [n] markers after the grounded segments. Offsets are UTF-8 byte
    positions (as Gemini reports them)."""
    if not supports:
        return text
    data = text.encode("utf-8")
    marks: dict[int, list[int]] = {}
    for end, chunk_ids in supports:
        nums = sorted({number_for[c] for c in chunk_ids if c in number_for})
        if nums and 0 < end <= len(data):
            marks.setdefault(end, [])
            marks[end].extend(n for n in nums if n not in marks[end])
    for end in sorted(marks, reverse=True):
        pos = end
        while pos < len(data) and (data[pos] & 0xC0) == 0x80:   # never split a character
            pos += 1
        tag = "".join(f"[{n}]" for n in sorted(marks[end])).encode()
        data = data[:pos] + tag + data[pos:]
    return data.decode("utf-8", errors="ignore")


def _json_list(raw: str, key: str) -> list[str]:
    text = (raw or "").strip()
    if text.startswith("```"):
        text = text.strip("`").removeprefix("json").strip()
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        try:
            data = json.loads(text[start:end + 1]) if start != -1 and end > start else {}
        except json.JSONDecodeError:
            data = {}
    values = data.get(key) if isinstance(data, dict) else data if isinstance(data, list) else []
    if isinstance(values, str):          # one question instead of a list
        values = [values]
    elif not isinstance(values, list):
        values = []
    out = []
    for v in values or []:
        if isinstance(v, str) and v.strip() and v.strip() not in out:
            out.append(v.strip()[:300])
    return out


_PLAN_PROMPT = (
    "You plan web research. Split the objective into the smallest set of focused, "
    "self-contained web search questions that together cover it (facts, current numbers, "
    "comparisons, primary sources). Prefer specific questions over broad ones. "
    'Reply with JSON only: {"queries": ["...", "..."]}'
)
_GAP_PROMPT = (
    "You review research findings against an objective. If something important is "
    "missing, contradictory or unverified, write at most {n} follow-up web search "
    'questions that would close the gap. If the findings are sufficient, return an empty list. '
    'Reply with JSON only: {{"follow_up": ["..."]}}'
)
_SEARCH_PROMPT = (
    "Answer the question using Google Search. Report concrete facts, figures, names and "
    "dates found in the sources, newest first when it matters. Note disagreements between "
    "sources. Be concise: short paragraphs or bullets, no introduction."
)
_CITE_RULES = (
    "\n\nCITATIONS: The findings below come from live web search and carry numbered source "
    "markers like [3]. Base factual claims on them and keep the matching [n] markers right "
    "after each claim (use only numbers from the Sources list). Do not invent sources or "
    "URLs. Where the findings disagree or are thin, say so plainly. Do not add your own "
    "Sources section; it is appended automatically."
)


async def _plan(objective: str, breadth: int) -> tuple[list[str], int]:
    try:
        result = await chat(
            ChatRequest(
                messages=[{"role": "system", "content": _PLAN_PROMPT},
                          {"role": "user", "content": f"Objective:\n{objective[:4000]}\n\nAt most {breadth} questions."}],
                temperature=0.2, max_tokens=400, json_mode=True,
            ),
            default_fast(),
        )
        queries = _json_list(result.text, "queries")[:breadth]
        return (queries or [objective[:300]]), result.usage.total_tokens
    except LLMError:
        return [objective[:300]], 0


def _gemini_search_model() -> ModelRef:
    ref = search_model()
    return ref if ref.provider == "gemini" else gemini_strong()


def _groq_search_model() -> ModelRef:
    ref = search_model()
    if ref.provider == "groq":
        return ref
    return ModelRef("groq", os.getenv("GROQ_SEARCH_MODEL", "groq/compound-mini").removeprefix("groq:"))


async def _search_gemini(query: str) -> tuple[str, list[Source], list[tuple[int, list[int]]], int]:
    result = await chat(
        ChatRequest(messages=[{"role": "system", "content": _SEARCH_PROMPT},
                              {"role": "user", "content": query}],
                    temperature=0.2, max_tokens=1200, web_search=True),
        _gemini_search_model(),
        fallback=False,
    )
    g = result.grounding
    return result.text, (g.sources if g else []), (g.supports if g else []), result.usage.total_tokens


async def _search_groq(query: str) -> tuple[str, list[Source], list, int]:
    result = await chat(
        ChatRequest(messages=[{"role": "system", "content": _SEARCH_PROMPT},
                              {"role": "user", "content": query}],
                    temperature=0.2, max_tokens=1200),
        _groq_search_model(),
        fallback=False,
    )
    sources = list(result.grounding.sources) if result.grounding else []
    if not sources:   # fall back to links the model wrote itself
        for title, url in re.findall(r"\[([^\]]{1,200})\]\((https?://[^)\s]+)\)", result.text):
            sources.append(Source(title=title, url=url, domain=url.split("//", 1)[-1].split("/", 1)[0]))
    return result.text, sources, [], result.usage.total_tokens


def search_backends() -> list[str]:
    backends = []
    if has_key("gemini") and os.getenv("RESEARCH_GEMINI_SEARCH", "true").lower() != "false":
        backends.append("gemini")
    if has_key("groq") and os.getenv("RESEARCH_GROQ_SEARCH", "true").lower() != "false":
        backends.append("groq")
    return backends


async def _search_one(query: str, book: SourceBook, backends: list[str]) -> Finding:
    events.activity(f"Searching: {query}", phase="search", query=query, status="running")
    last_error = "no search backend"
    for backend in backends:
        try:
            if backend == "gemini":
                text, sources, supports, tokens = await _search_gemini(query)
            else:
                text, sources, supports, tokens = await _search_groq(query)
        except LLMError as exc:
            last_error = f"{backend}: {exc.kind}"
            continue
        number_for: dict[int, int] = {}
        ids: list[int] = []
        for idx, src in enumerate(sources):
            if not src.url:
                continue
            n = book.add(src)
            number_for[idx] = n
            if n not in ids:
                ids.append(n)
        text = insert_citations(text, supports, number_for)
        if not supports and ids and text and not re.search(r"\[\d+\]", text):
            text = f"{text}\n(Sources: {''.join(f'[{n}]' for n in ids)})"
        events.activity(f"Found {len(ids)} source{'s' if len(ids) != 1 else ''} for: {query}",
                        phase="search", query=query, status="done", found=len(ids))
        events.emit({"kind": "sources", "sources": book.as_list()})
        return Finding(query=query, text=text, source_ids=ids, tokens=tokens)
    events.activity(f"Search failed: {query}", phase="search", query=query, status="error")
    return Finding(query=query, error=last_error)


async def _gaps(objective: str, findings: list[Finding], limit: int) -> tuple[list[str], int]:
    summary = "\n\n".join(f"Q: {f.query}\n{f.text[:1500]}" for f in findings if f.text)
    if not summary:
        return [], 0
    try:
        result = await chat(
            ChatRequest(
                messages=[{"role": "system", "content": _GAP_PROMPT.format(n=limit)},
                          {"role": "user", "content": f"Objective:\n{objective[:3000]}\n\nFindings:\n{summary[:12000]}"}],
                temperature=0.1, max_tokens=300, json_mode=True,
            ),
            default_fast(),
        )
        asked = {f.query.lower() for f in findings}
        follow = [q for q in _json_list(result.text, "follow_up") if q.lower() not in asked][:limit]
        return follow, result.usage.total_tokens
    except LLMError:
        return [], 0


def _sources_section(book: SourceBook) -> str:
    lines = [f"{i}. [{s.title or s.domain or s.url}]({s.url})" + (f" ({s.domain})" if s.domain and s.domain != s.title else "")
             for i, s in enumerate(book.items, 1)]
    return "\n\n## Sources\n\n" + "\n".join(lines) if lines else ""


async def deep_research(*, objective: str, context: str, system_prompt: str, model: str,
                        temperature: float, max_tokens: int, tool_names: list[str]) -> AgentResult:
    started = time.perf_counter()
    backends = search_backends()
    if not backends:
        events.activity("No live search configured: answering from model knowledge", phase="notice")
        result = await run_with_tools(
            system_prompt=system_prompt + "\n\nNo live web search is available for this run. Mark any "
            "claim that would need a live lookup as unverified.",
            user_content=context, model=model, temperature=temperature,
            max_tokens=max_tokens, tool_names=tool_names,
        )
        return result

    breadth = _int_env("RESEARCH_BREADTH", 3, 1, 6)
    depth = _int_env("RESEARCH_DEPTH", 2, 1, 3)
    events.activity("Planning searches", phase="plan")
    queries, tokens = await _plan(objective, breadth)
    events.activity(f"Planned {len(queries)} search{'es' if len(queries) != 1 else ''}",
                    phase="plan", queries=queries)

    book = SourceBook()
    findings: list[Finding] = []
    for round_no in range(depth):
        batch = await asyncio.gather(*(_search_one(q, book, backends) for q in queries))
        findings.extend(batch)
        tokens += sum(f.tokens for f in batch)
        if round_no == depth - 1:
            break
        follow, gap_tokens = await _gaps(objective, findings, limit=2)
        tokens += gap_tokens
        if not follow:
            break
        events.activity(f"Following up on {len(follow)} gap{'s' if len(follow) != 1 else ''}",
                        phase="plan", queries=follow, round=round_no + 2)
        queries = follow

    useful = [f for f in findings if f.text]
    if not useful:
        errors = "; ".join(f.error or "" for f in findings)
        raise AgentExecutionError(f"Every web search failed ({errors}).")

    events.activity(f"Writing the brief from {len(book.items)} sources", phase="write",
                    sources_count=len(book.items))
    numbered = "\n".join(f"[{i}] {s.title}" + (f" — {s.domain}" if s.domain else "")
                         for i, s in enumerate(book.items, 1))
    findings_block = "\n\n".join(f"### {f.query}\n{f.text}" for f in useful)
    user_content = (
        f"{context}\n\nSources:\n{numbered or '(none)'}\n\nResearch findings:\n{findings_block}"
    )
    result = await run_with_tools(
        system_prompt=system_prompt + _CITE_RULES,
        user_content=user_content, model=model, temperature=min(temperature, 0.4),
        max_tokens=max_tokens, tool_names=tool_names,
    )
    artifact = result.artifact.rstrip()
    artifact = re.sub(r"\n#{1,3}\s*(Sources|References)\s*\n[\s\S]*$", "", artifact).rstrip()
    artifact += _sources_section(book)
    return AgentResult(
        artifact=artifact,
        tokens=tokens + result.tokens,
        latency_ms=int((time.perf_counter() - started) * 1000),
        truncated=result.truncated,
        tool_calls=result.tool_calls,
        model=result.model,
        sources=book.as_list(),
    )
