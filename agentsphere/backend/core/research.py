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
from urllib.parse import urlsplit, urlunsplit

from core import events
from core.common import AgentExecutionError, AgentResult, run_with_tools
from core.llm import (
    ChatRequest, LLMError, ModelRef, Source, chat, default_fast, gemini_strong, has_key, parse_model, search_model,
)

MAX_FINDINGS_CHARS = 24000
_SOURCES_HEADING_RE = re.compile(r"^(#{1,3})[ \t]+(?:sources|references)[ \t]*:?[ \t]*$", re.IGNORECASE)
_ANY_HEADING_RE = re.compile(r"^(#{1,6})[ \t]+")
_FENCE_LINE_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})")
_MD_LINK_RE = re.compile(r"\[([^\]]{1,200})\]\((https?://(?:[^()\s]|\([^()\s]*\))+)\)")
_INLINE_CITE_RE = re.compile(r"\[(\d+)\](?!\()")


def _int_env(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.getenv(name, default))
    except (TypeError, ValueError):
        value = default
    return max(low, min(high, value))


def _bool_env(name: str, default: bool = True) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _safe_url(url: str) -> Optional[str]:
    raw = (url or "").strip()
    if not raw:
        return None
    try:
        parts = urlsplit(raw)
    except ValueError:
        return None
    if parts.scheme.lower() not in {"http", "https"} or not parts.hostname:
        return None
    return raw


def _domain_from_url(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        host = ""
    return host.removeprefix("www.")


def _one_line(text: str) -> str:
    return " ".join((text or "").splitlines()).strip()


def _escape_md_title(title: str) -> str:
    return _one_line(title).replace("[", r"\[").replace("]", r"\]")


def _escape_md_url(url: str) -> str:
    return re.sub(r"\s+", "%20", url).replace("(", "%28").replace(")", "%29")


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
        raw = (src.url or "").strip()
        try:
            parts = urlsplit(raw)
            host = (parts.hostname or "").lower()
        except ValueError:
            return raw.lower()
        is_redirect = (
            host == "vertexaisearch.cloud.google.com"
            or "vertexaisearch" in host
            or "grounding-api-redirect" in host
        )
        title_clean = _one_line(src.title).lower()
        if is_redirect and title_clean:
            return f"title:{title_clean}|{_one_line(src.domain).lower()}"
        netloc = parts.netloc.lower()
        path = parts.path.rstrip("/")
        return urlunsplit((parts.scheme.lower(), netloc, path, parts.query, ""))

    def add(self, src: Source) -> int:
        safe = _safe_url(src.url)
        if not safe:
            return 0
        cleaned = Source(
            title=_one_line(src.title),
            url=safe,
            domain=_one_line(src.domain),
        )
        key = self._key(cleaned)
        if key not in self._by_key:
            self.items.append(cleaned)
            self._by_key[key] = len(self.items)
        return self._by_key[key]

    def as_list(self) -> list[dict]:
        return [{"id": i + 1, **s.as_dict()} for i, s in enumerate(self.items)]


def _insert_citations_with_count(
    text: str, supports: list[tuple[int, list[int]]], number_for: dict[int, int]
) -> tuple[str, int]:
    """Insert [n] markers after grounded segments, snapping offsets to UTF-8
    character boundaries before grouping/deduplicating. Returns (text, count)."""
    if not supports:
        return text, 0
    data = text.encode("utf-8")
    marks: dict[int, set[int]] = {}
    for end, chunk_ids in supports:
        nums = {number_for[c] for c in chunk_ids if c in number_for}
        if nums and isinstance(end, int) and not isinstance(end, bool) and 0 < end <= len(data):
            pos = end
            while pos < len(data) and (data[pos] & 0xC0) == 0x80:   # never split a character
                pos += 1
            marks.setdefault(pos, set()).update(nums)
    if not marks:
        return text, 0
    inserted = 0
    for pos in sorted(marks, reverse=True):
        sorted_nums = sorted(marks[pos])
        inserted += len(sorted_nums)
        tag = "".join(f"[{n}]" for n in sorted_nums).encode()
        data = data[:pos] + tag + data[pos:]
    return data.decode("utf-8", errors="ignore"), inserted


def insert_citations(text: str, supports: list[tuple[int, list[int]]], number_for: dict[int, int]) -> str:
    """Insert [n] markers after the grounded segments. Offsets are UTF-8 byte
    positions (as Gemini reports them)."""
    out, _ = _insert_citations_with_count(text, supports, number_for)
    return out


def _remap_inline_citations(text: str, number_for: dict[int, int]) -> tuple[str, int]:
    """Remap local 1-based inline [n] markers (e.g. from Groq fallback) to
    global SourceBook IDs via `number_for`."""
    remapped = 0

    def _replace(match: re.Match) -> str:
        nonlocal remapped
        local_idx = int(match.group(1)) - 1
        if local_idx in number_for:
            remapped += 1
            return f"[{number_for[local_idx]}]"
        return match.group(0)

    return _INLINE_CITE_RE.sub(_replace, text), remapped


def _json_list(raw: str, key: str) -> list[str]:
    text = (raw or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?[ \t]*\r?\n?", "", text, count=1, flags=re.IGNORECASE)
        text = re.sub(r"\r?\n?```$", "", text).strip()
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        candidates = [i for i in (text.find("{"), text.find("[")) if i != -1]
        data = {}
        for start in sorted(candidates):
            try:
                obj, _ = decoder.raw_decode(text, start)
                if isinstance(obj, (dict, list)):
                    data = obj
                    break
            except json.JSONDecodeError:
                continue
    values = data.get(key) if isinstance(data, dict) else data if isinstance(data, list) else []
    if isinstance(values, str):          # one question instead of a list
        values = [values]
    elif not isinstance(values, list):
        values = []
    out: list[str] = []
    seen: set[str] = set()
    for v in values or []:
        if isinstance(v, str):
            item = v.strip()[:300]
            low = item.lower()
            if item and low not in seen:
                seen.add(low)
                out.append(item)
    return out


def _strip_sources_section(text: str) -> str:
    """Remove model-written Sources/References sections while skipping fenced
    code blocks and preserving any subsequent heading at equal or higher level."""
    lines = text.splitlines()
    out: list[str] = []
    in_fence = False
    fence_char = ""
    fence_len = 0
    skip_level: Optional[int] = None
    for line in lines:
        fm = _FENCE_LINE_RE.match(line)
        if fm:
            marker = fm.group(1)
            if not in_fence:
                in_fence, fence_char, fence_len = True, marker[0], len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and not line[fm.end():].strip():
                in_fence = False
            if skip_level is None:
                out.append(line)
            continue
        if not in_fence:
            if skip_level is not None:
                hm = _ANY_HEADING_RE.match(line)
                if hm and len(hm.group(1)) <= skip_level:
                    skip_level = None
                else:
                    continue
            sm = _SOURCES_HEADING_RE.match(line)
            if sm:
                skip_level = len(sm.group(1))
                continue
        if skip_level is None:
            out.append(line)
    return "\n".join(out).rstrip()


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
    parsed = parse_model(os.getenv("GROQ_SEARCH_MODEL"))
    if parsed and parsed.provider == "groq":
        return parsed
    return ModelRef("groq", "groq/compound-mini")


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
        for title, url in _MD_LINK_RE.findall(result.text or ""):
            sources.append(Source(title=title, url=url, domain=_domain_from_url(url)))
    return result.text, sources, [], result.usage.total_tokens


def search_backends() -> list[str]:
    backends = []
    if has_key("gemini") and _bool_env("RESEARCH_GEMINI_SEARCH", True):
        backends.append("gemini")
    if has_key("groq") and _bool_env("RESEARCH_GROQ_SEARCH", True):
        backends.append("groq")
    preferred = search_model().provider
    if preferred in backends:
        backends.remove(preferred)
        backends.insert(0, preferred)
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
        if not (text or "").strip():
            last_error = f"{backend}: empty"
            continue
        number_for: dict[int, int] = {}
        ids: list[int] = []
        for idx, src in enumerate(sources):
            if not src.url:
                continue
            n = book.add(src)
            if not n:
                continue
            number_for[idx] = n
            if n not in ids:
                ids.append(n)
        text, inserted = _insert_citations_with_count(text, supports, number_for)
        if inserted == 0 and ids and text:
            text, remapped = _remap_inline_citations(text, number_for)
            if remapped == 0:
                text = f"{text}\n(Sources: {''.join(f'[{n}]' for n in ids)})"
        events.activity(f"Found {len(ids)} source{'s' if len(ids) != 1 else ''} for: {query}",
                        phase="search", query=query, status="done", found=len(ids))
        if book.items:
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
    lines = []
    for i, s in enumerate(book.items, 1):
        safe_url = _safe_url(s.url)
        if not safe_url:
            continue
        raw_title = _one_line(s.title) or _one_line(s.domain) or safe_url
        safe_title = _escape_md_title(raw_title)
        safe_domain = _one_line(s.domain)
        suffix = f" ({safe_domain})" if safe_domain and safe_domain != raw_title else ""
        lines.append(f"{i}. [{safe_title}]({_escape_md_url(safe_url)}){suffix}")
    return "\n\n## Sources\n\n" + "\n".join(lines) if lines else ""


def _cap_findings(useful: list[Finding], limit: int = MAX_FINDINGS_CHARS) -> str:
    per_finding = max(500, limit // max(1, len(useful)))
    parts: list[str] = []
    used = 0
    for f in useful:
        budget = min(per_finding, limit - used)
        if budget <= 0:
            break
        header = f"### {f.query}\n"
        body_budget = max(0, budget - len(header))
        body = f.text if len(f.text) <= body_budget else f.text[:body_budget].rstrip() + "..."
        block = header + body
        parts.append(block)
        used += len(block) + 2
    return "\n\n".join(parts)


async def deep_research(*, objective: str, context: str, system_prompt: str, model: str,
                        temperature: float, max_tokens: int, tool_names: list[str]) -> AgentResult:
    objective = (objective or "").strip()
    if not objective:
        raise AgentExecutionError("Research objective is empty.")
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
    numbered = "\n".join(
        f"[{i}] {_one_line(s.title)}" + (f" — {_one_line(s.domain)}" if s.domain else "")
        for i, s in enumerate(book.items, 1)
    )
    findings_block = _cap_findings(useful)
    user_content = (
        f"{context}\n\nSources:\n{numbered or '(none)'}\n\nResearch findings:\n{findings_block}"
    )
    result = await run_with_tools(
        system_prompt=system_prompt + _CITE_RULES,
        user_content=user_content, model=model, temperature=min(temperature, 0.4),
        max_tokens=max_tokens, tool_names=tool_names,
    )
    artifact = _strip_sources_section(result.artifact.rstrip())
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
