"""Deterministic merger: no LLM, no re-typing, no truncation.

Parses every specialist's output, names each deliverable, and assembles the
exact format the frontend regex expects:

    ### <filename.ext>
```<language>
    <complete file content>
```
"""
import re
import time
from dataclasses import dataclass
from typing import Optional

from core.common import AgentResult
from core.state import WorkspaceState, is_skipped

# Agents whose output is real files. Everything else is saved as <agent>.md.
CODE_AGENTS = {"coder", "designer_architect"}
# Provide context to other agents but are not deliverables themselves.
CONTEXT_ONLY_AGENTS = {"memory_archivist"}

_FENCE_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})([^`\n]*)$")
_HEADING_RE = re.compile(
    r"^[ \t]{0,3}#{1,6}[ \t]+`?((?:[^\s`#]*/)?(?:[^/\s`#]*\.[A-Za-z][A-Za-z0-9]*|Dockerfile|Makefile|LICENSE|Procfile))`?[ \t]*:?[ \t]*$"
)

_EXT_LANG = {
    "py": "python", "js": "javascript", "mjs": "javascript", "jsx": "jsx",
    "ts": "typescript", "tsx": "tsx", "html": "html", "htm": "html",
    "css": "css", "scss": "scss", "json": "json", "sql": "sql",
    "sh": "bash", "bash": "bash", "md": "markdown", "markdown": "markdown",
    "yml": "yaml", "yaml": "yaml", "toml": "toml", "txt": "text",
    "java": "java", "go": "go", "rs": "rust", "rb": "ruby", "php": "php",
    "c": "c", "cpp": "cpp", "h": "c", "cs": "csharp", "xml": "xml",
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


def _parse_blocks(text: str) -> list:
    """Line-based fenced-block parser. A `### file.ext` heading directly before
    a fence names the block. Nested fences (with a language tag) inside a block
    are tracked so markdown files containing code samples stay intact."""
    lines = (text or "").replace("\r\n", "\n").split("\n")
    blocks = []
    pending = None
    i, n = 0, len(lines)

    while i < n:
        line = lines[i]

        heading = _HEADING_RE.match(line)
        if heading:
            pending = heading.group(1)
            i += 1
            continue

        fence = _FENCE_RE.match(line)
        if not fence:
            if line.strip():
                pending = None
            i += 1
            continue

        marker = fence.group(1)
        lang = (fence.group(2).strip().split() or [""])[0].lower()
        ch, size = marker[0], len(marker)
        body, depth, closed = [], 0, False
        i += 1

        while i < n:
            cur = lines[i]
            m = _FENCE_RE.match(cur)
            if m and m.group(1)[0] == ch and len(m.group(1)) >= size:
                if m.group(2).strip():
                    depth += 1          # nested opener
                elif depth > 0:
                    depth -= 1          # nested closer
                else:
                    closed = True
                    i += 1
                    break
            body.append(cur)
            i += 1

        blocks.append(_Block(pending, lang, "\n".join(body), closed))
        pending = None

    return blocks


def _clean_name(name: Optional[str]) -> Optional[str]:
    if not name:
        return None
    normalized = name.replace("\\", "/").strip()
    if normalized.startswith("/") or re.match(r"^[A-Za-z]:", normalized) or "\x00" in normalized:
        return None
    parts = [p for p in normalized.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    return "/".join(parts)


def _lang_for(name: str, block_lang: str) -> str:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return _EXT_LANG.get(ext) or block_lang or "text"


def _unique_name(name: str, taken: set) -> str:
    if name.lower() not in taken:
        return name
    stem, dot, ext = name.rpartition(".")
    if not dot:
        stem, ext = name, ""
    n = 2
    while True:
        candidate = f"{stem}_v{n}.{ext}" if ext else f"{stem}_v{n}"
        if candidate.lower() not in taken:
            return candidate
        n += 1


def _render(name: str, lang: str, content: str) -> str:
    # A longer outer fence preserves literal code examples, in Markdown
    # and in source files. It survives both browser parsing and refinement.
    body = content.replace("\r\n", "\n")
    longest = max((len(m[0]) for m in re.finditer(r"`{3,}", body)), default=2)
    marker = "`" * (longest + 1)
    return f"### {name}\n{marker}{lang}\n{body}\n{marker}"


def _deliverables(agent: str, output: str):
    """Returns ([(raw_name|None, lang, content)], truncated)."""
    text = (output or "").strip()
    if not text or is_skipped(text):
        return [], False

    blocks = _parse_blocks(text)
    headed = [b for b in blocks if b.name]

    if headed or (agent in CODE_AGENTS and blocks):
        items = [(b.name, b.lang, b.content) for b in blocks if b.content.strip() or (b.name and b.closed)]
        truncated = any(not b.closed for b in blocks)
        return items, truncated

    # Prose (or code without any fences): keep it whole as a markdown document.
    return [(f"{agent}.md", "markdown", text)], False


async def run_merger(state: WorkspaceState) -> AgentResult:
    start = time.perf_counter()

    names = state.get("specialist_name", []) or []
    outputs = state.get("specialist_output", []) or []

    files: list = []   # [name, lang, content]
    index: dict = {}   # lower-case name -> position in files

    def _add(name: str, lang: str, content: str) -> None:
        index[name.lower()] = len(files)
        files.append([name, lang, content])

    # Modifier mode: start from the previous artifact so untouched files survive.
    if state.get("mode") == "modifier":
        for block in _parse_blocks(state.get("base_artifact") or ""):
            clean = _clean_name(block.name)
            if clean and clean.lower() not in index:
                _add(clean, _lang_for(clean, block.lang), block.content)

    produced: set = set()
    truncated = False

    for agent, output in zip(names, outputs):
        if agent in CONTEXT_ONLY_AGENTS:
            continue
        items, cut = _deliverables(agent, output or "")
        truncated = truncated or cut

        for raw_name, lang, content in items:
            name = _clean_name(raw_name) or _clean_name(_GUESS_NAMES.get(lang, "file.txt"))
            key = name.lower()

            if key in produced:
                # Two deliverables with the same name in one run: keep both.
                name = _unique_name(name, set(index))
                key = name.lower()
                _add(name, _lang_for(name, lang), content)
            elif key in index:
                # Revised version of an existing file: replace in place.
                pos = index[key]
                files[pos] = [files[pos][0], _lang_for(files[pos][0], lang), content]
            else:
                _add(name, _lang_for(name, lang), content)

            produced.add(key)

    if not files:
        files.append(["output.md", "markdown", "No deliverables were produced by the specialists."])

    artifact = "\n\n".join(_render(n, l, c) for n, l, c in files)
    latency_ms = int((time.perf_counter() - start) * 1000)
    return AgentResult(artifact=artifact, tokens=0, latency_ms=latency_ms, truncated=truncated)