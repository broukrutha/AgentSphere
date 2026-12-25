"""Deterministic merger: no LLM, no re-typing, no truncation.

Parses every specialist's output, names each deliverable, and assembles the
exact format the frontend regex expects:

    ### <filename.ext>
```<language>
    <complete file content>
```
"""
import logging
import re
import time
from dataclasses import dataclass
from itertools import zip_longest
from typing import Optional

from core.common import AgentResult
from core.state import WorkspaceState

logger = logging.getLogger(__name__)

# Agents whose output is real files. Everything else is saved as <agent>.md.
CODE_AGENTS = {"coder", "designer_architect"}
# Provide context to other agents but are not deliverables themselves.
CONTEXT_ONLY_AGENTS = {"memory_archivist"}

MAX_PATH_LEN = 240
MAX_FILE_COUNT = 500
MAX_FILE_BYTES = 5_000_000
MAX_TOTAL_BYTES = 20_000_000

_FENCE_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})([^`\n]*)$")
_KNOWN_FILES_ALT = "|".join(
    ("Dockerfile", "Makefile", "Procfile", "LICENSE", "Gemfile", "Rakefile", "Vagrantfile", "README", "CHANGELOG")
)
_HEADING_RE = re.compile(
    r"^[ \t]{0,3}#{1,6}[ \t]+"
    r"(?:\*\*`?[ \t]*|`(?:\*\*)?[ \t]*)?"
    r"("
    r"[/\\][^\s`*#]+"
    r"|(?:[^\s`*#]+[/\\])+(?:"
    rf"(?:{_KNOWN_FILES_ALT})"
    r"|\.[A-Za-z][A-Za-z0-9._+-]*"
    r"|[^\s`*#]+\.[A-Za-z][A-Za-z0-9+-]*\.?"
    r")"
    rf"|(?:{_KNOWN_FILES_ALT})"
    r"|\.[A-Za-z][A-Za-z0-9._+-]*"
    r"|[^\s`*#]+\.[A-Za-z][A-Za-z0-9+-]*\.?"
    r")"
    r"(?:[ \t]*`?\*\*|[ \t]*`)?"
    r"[ \t]*:?[ \t]*$",
    re.IGNORECASE,
)
_CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_BACKTICK_RUN_RE = re.compile(r"`+")
_SKIP_PREFIXES = ("[Skipped —", "[Skipped -")

_EXT_LANG = {
    "py": "python", "js": "javascript", "mjs": "javascript", "jsx": "jsx",
    "ts": "typescript", "tsx": "tsx", "html": "html", "htm": "html",
    "css": "css", "scss": "scss", "json": "json", "sql": "sql",
    "sh": "bash", "bash": "bash", "md": "markdown", "markdown": "markdown",
    "yml": "yaml", "yaml": "yaml", "toml": "toml", "txt": "text",
    "java": "java", "go": "go", "rs": "rust", "rb": "ruby", "php": "php",
    "c": "c", "cpp": "cpp", "h": "c", "cs": "csharp", "xml": "xml",
    "c++": "cpp", "h++": "cpp",
    "env": "bash", "dockerfile": "dockerfile",
}

# Filename guesses for unlabeled fenced blocks (keyed by fence language).
_GUESS_NAMES = {
    "python": "main.py", "py": "main.py",
    "javascript": "script.js", "js": "script.js",
    "typescript": "index.ts", "ts": "index.ts",
    "jsx": "App.jsx", "tsx": "App.tsx",
    "html": "index.html", "css": "styles.css",
    "json": "data.json", "sql": "schema.sql",
    "bash": "script.sh", "sh": "script.sh",
    "markdown": "notes.md", "md": "notes.md",
    "yaml": "config.yaml", "yml": "config.yaml",
}


@dataclass
class _Block:
    name: Optional[str]
    lang: str
    content: str
    closed: bool


def _has_paired_bare_fence(lines: list[str], start: int, ch: str, size: int) -> bool:
    """Inside a markdown fenced block, detect whether a bare fence at `start`
    opens a nested unlabeled code block (even number of bare fences remaining
    before the next file heading or tagged fence opener)."""
    bare_remaining = 0
    for j in range(start + 1, len(lines)):
        cur = lines[j]
        if _HEADING_RE.match(cur):
            break
        m = _FENCE_RE.match(cur)
        if not m:
            continue
        if m.group(1)[0] == ch and len(m.group(1)) >= size:
            if m.group(2).strip():
                break
            bare_remaining += 1
    return bare_remaining >= 2 and bare_remaining % 2 == 0


def _parse_blocks_with_prose(text: str) -> tuple[list[_Block], str]:
    """Line-based fenced-block parser returning (blocks, surrounding_prose).
    A `### file.ext` heading directly before a fence names the block. Nested
    fences (tagged, or unlabeled pairs inside markdown) stay intact."""
    lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks: list[_Block] = []
    prose_lines: list[str] = []
    pending: Optional[str] = None
    pending_line: Optional[str] = None
    i, n = 0, len(lines)

    while i < n:
        line = lines[i]

        heading = _HEADING_RE.match(line)
        if heading:
            if pending_line is not None:
                prose_lines.append(pending_line)
            pending = heading.group(1)
            pending_line = line
            i += 1
            continue

        fence = _FENCE_RE.match(line)
        if not fence:
            if line.strip():
                if pending_line is not None:
                    prose_lines.append(pending_line)
                    pending_line = None
                pending = None
            prose_lines.append(line)
            i += 1
            continue

        marker = fence.group(1)
        lang = (fence.group(2).strip().split() or [""])[0].lower()
        ch, size = marker[0], len(marker)
        is_md = lang in {"markdown", "md"}
        body, depth, closed = [], 0, False
        i += 1

        while i < n:
            cur = lines[i]
            m = _FENCE_RE.match(cur)
            if m and m.group(1)[0] == ch and len(m.group(1)) >= size:
                if m.group(2).strip():
                    depth += 1          # nested tagged opener
                elif depth > 0:
                    depth -= 1          # nested closer
                elif is_md and _has_paired_bare_fence(lines, i, ch, size):
                    depth += 1          # nested unlabeled opener inside markdown
                else:
                    closed = True
                    i += 1
                    break
            body.append(cur)
            i += 1

        blocks.append(_Block(pending, lang, "\n".join(body), closed))
        pending = None
        pending_line = None

    if pending_line is not None:
        prose_lines.append(pending_line)
    return blocks, "\n".join(prose_lines).strip()


def _parse_blocks(text: str) -> list[_Block]:
    """Line-based fenced-block parser. A `### file.ext` heading directly before
    a fence names the block. Nested fences inside a block are tracked so
    markdown files containing code samples stay intact."""
    blocks, _ = _parse_blocks_with_prose(text)
    return blocks


def _clean_name(name: Optional[str]) -> Optional[str]:
    if not isinstance(name, str) or not name:
        return None
    if _CTRL_CHAR_RE.search(name):
        return None
    normalized = name.replace("\\", "/").strip()
    if not normalized or normalized.startswith("/") or re.match(r"^[A-Za-z]:", normalized):
        return None
    parts: list[str] = []
    for raw_seg in normalized.split("/"):
        if raw_seg not in (".", "..") and raw_seg.endswith((" ", ".")):
            return None
        seg = raw_seg.strip()
        if seg in ("", "."):
            continue
        if seg == ".." or seg.endswith("."):
            return None
        parts.append(seg)
    if not parts:
        return None
    cleaned = "/".join(parts)
    if len(cleaned) > MAX_PATH_LEN:
        return None
    return cleaned


def _lang_for(name: str, block_lang: str) -> str:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return _EXT_LANG.get(ext) or block_lang or "text"


def _unique_name(name: str, taken: set) -> str:
    if name.lower() not in taken:
        return name
    dir_prefix, sep, base = name.rpartition("/")
    if base.startswith(".") and "." not in base[1:]:
        stem, ext = base, ""
    else:
        stem, dot, ext = base.rpartition(".")
        if not dot:
            stem, ext = base, ""
    n = 2
    while True:
        new_base = f"{stem}_v{n}.{ext}" if ext else f"{stem}_v{n}"
        candidate = f"{dir_prefix}{sep}{new_base}"
        if candidate.lower() not in taken:
            return candidate
        n += 1


def _soften_fences(text: str) -> str:
    """Inside a markdown file, turn ``` fences into ~~~ so they cannot
    terminate the outer fenced block the frontend parses."""
    out = []
    for line in text.split("\n"):
        m = _FENCE_RE.match(line)
        if m and m.group(1)[0] == "`":
            line = line.replace(m.group(1), "~" * len(m.group(1)), 1)
        out.append(line)
    return "\n".join(out)


def _render(name: str, lang: str, content: str) -> str:
    body = content.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
    if lang == "markdown":
        body = _soften_fences(body)
    longest = max((len(m.group(0)) for m in _BACKTICK_RUN_RE.finditer(body)), default=0)
    fence = "`" * max(3, longest + 1)
    return f"### {name}\n{fence}{lang}\n{body}\n{fence}"


def _deliverables(agent: str, output: str):
    """Returns ([(raw_name|None, lang, content)], truncated)."""
    text = (output or "").strip()
    if not text or text.startswith(_SKIP_PREFIXES):
        return [], False

    blocks, prose = _parse_blocks_with_prose(text)
    headed = [b for b in blocks if b.name]
    truncated = any(not b.closed for b in blocks)

    if headed or (agent in CODE_AGENTS and blocks):
        items = [(b.name, b.lang, b.content) for b in blocks if b.content.strip()]
        if agent not in CODE_AGENTS and prose:
            items.insert(0, (f"{agent}.md", "markdown", prose))
        return items, truncated

    # Prose (or code without any fences): keep it whole as a markdown document.
    return [(f"{agent}.md", "markdown", text)], truncated


async def run_merger(state: WorkspaceState) -> AgentResult:
    start = time.perf_counter()

    names = state.get("specialist_name", []) or []
    outputs = state.get("specialist_output", []) or []

    files: list = []   # [name, lang, content]
    index: dict = {}   # lower-case name -> position in files
    total_bytes = 0

    def _byte_len(text: str) -> int:
        return len(text.encode("utf-8"))

    def _add(name: str, lang: str, content: str) -> bool:
        nonlocal total_bytes
        size = _byte_len(content)
        if len(files) >= MAX_FILE_COUNT or size > MAX_FILE_BYTES or total_bytes + size > MAX_TOTAL_BYTES:
            logger.warning("Skipping artifact %r due to export size/count limits.", name)
            return False
        index[name.lower()] = len(files)
        files.append([name, lang, content])
        total_bytes += size
        return True

    def _replace(pos: int, lang: str, content: str) -> bool:
        nonlocal total_bytes
        old_size = _byte_len(files[pos][2])
        new_size = _byte_len(content)
        if new_size > MAX_FILE_BYTES or total_bytes - old_size + new_size > MAX_TOTAL_BYTES:
            logger.warning("Skipping replacement for %r due to export size limits.", files[pos][0])
            return False
        files[pos] = [files[pos][0], _lang_for(files[pos][0], lang), content]
        total_bytes += new_size - old_size
        return True

    # Modifier mode: start from the previous artifact so untouched files survive.
    if state.get("mode") == "modifier":
        base_artifact = state.get("base_artifact") or ""
        base_blocks = _parse_blocks(base_artifact)
        if base_blocks:
            for block in base_blocks:
                clean = _clean_name(block.name)
                if clean and clean.lower() not in index and block.content.strip():
                    _add(clean, _lang_for(clean, block.lang), block.content)
        elif base_artifact.strip():
            _add("output.md", "markdown", base_artifact.strip())

    produced: set = set()
    truncated = False

    for agent, output in zip_longest(names, outputs, fillvalue=""):
        if not agent or agent in CONTEXT_ONLY_AGENTS:
            continue
        items, cut = _deliverables(agent, output or "")
        truncated = truncated or cut

        for raw_name, lang, content in items:
            if raw_name is not None:
                name = _clean_name(raw_name)
                if not name:
                    logger.warning("Dropping artifact with invalid path %r from %s.", raw_name, agent)
                    continue
            else:
                name = _clean_name(_GUESS_NAMES.get(lang, "file.txt"))
                if not name:
                    continue
            key = name.lower()

            if key in produced:
                # Two deliverables with the same name in one run: keep both.
                unique = _unique_name(name, set(index))
                if _clean_name(unique) and _add(unique, _lang_for(unique, lang), content):
                    produced.add(key)
            elif key in index:
                # Revised version of an existing file: replace in place.
                if _replace(index[key], lang, content):
                    produced.add(key)
            else:
                if _add(name, _lang_for(name, lang), content):
                    produced.add(key)

    if not files:
        files.append(["output.md", "markdown", "No deliverables were produced by the specialists."])

    artifact = "\n\n".join(_render(n, l, c) for n, l, c in files)
    latency_ms = int((time.perf_counter() - start) * 1000)
    return AgentResult(artifact=artifact, tokens=0, latency_ms=latency_ms, truncated=truncated)