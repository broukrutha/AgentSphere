// Purely cosmetic helper: guesses a display filename + syntax-highlighting
// language for a specialist's output, since the backend currently sends a
// label + markdown string, not a real filename. Never persisted, never sent
// back to the backend — used only to decide what OutputPanel renders.

const LABEL_HINTS: { pattern: RegExp; base: string; ext: string; lang: string }[] = [
  { pattern: /\b(?:schema|database|migration\b.*\bsql|sql)\b/i, base: "schema", ext: "sql", lang: "sql" },
  { pattern: /\b(?:migration|migrate)\b/i, base: "migration", ext: "js", lang: "javascript" },
  { pattern: /\b(?:react|component|frontend|ui)\b/i, base: "component", ext: "tsx", lang: "tsx" },
  { pattern: /\b(?:api|server|backend|route)\b/i, base: "server", ext: "ts", lang: "typescript" },
  { pattern: /\b(?:config|settings)\b/i, base: "config", ext: "json", lang: "json" },
  { pattern: /\b(?:test|spec)\b/i, base: "test", ext: "ts", lang: "typescript" },
  { pattern: /\b(?:style|css)\b/i, base: "styles", ext: "css", lang: "css" },
  { pattern: /\b(?:python|script)\b/i, base: "script", ext: "py", lang: "python" },
];

const FENCE_LANG_TO_EXT: Record<string, string> = {
  sql: "sql",
  javascript: "js",
  js: "js",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  jsx: "jsx",
  json: "json",
  python: "py",
  py: "py",
  css: "css",
  html: "html",
  bash: "sh",
  shell: "sh",
  sh: "sh",
  svg: "svg",
  md: "md",
  markdown: "md",
  yaml: "yaml",
  yml: "yml",
  xml: "xml",
  toml: "toml",
  csv: "csv",
  tsv: "tsv",
  txt: "txt",
  go: "go",
  rs: "rs",
  rust: "rs",
  java: "java",
  c: "c",
  cpp: "cpp",
  rb: "rb",
  ruby: "rb",
  php: "php",
};

const EXT_TO_LANG: Record<string, string> = {
  sql: "sql",
  js: "javascript",
  ts: "typescript",
  tsx: "tsx",
  jsx: "jsx",
  json: "json",
  py: "python",
  css: "css",
  html: "html",
  sh: "bash",
  svg: "svg",
  md: "markdown",
  markdown: "markdown",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  toml: "toml",
  csv: "csv",
  tsv: "tsv",
  txt: "text",
  go: "go",
  rs: "rust",
  java: "java",
  c: "c",
  cpp: "cpp",
  rb: "ruby",
  php: "php",
};

const NON_CODE_EXTS = new Set(["md", "markdown", "txt"]);

interface OpenFence {
  char: "`" | "~";
  len: number;
  info: string;
}

function matchOpenFence(line: string): OpenFence | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  const char = marker[0] as "`" | "~";
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, len: marker.length, info };
}

function isCloseFence(line: string, char: "`" | "~", minLen: number): boolean {
  const match = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
  if (!match) return false;
  return match[1][0] === char && match[1].length >= minLen;
}

function parseSingleFence(content: string): { lang: string; body: string } | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return null;
  const open = matchOpenFence(lines[0]);
  if (!open) return null;
  for (let i = 1; i < lines.length; i++) {
    if (isCloseFence(lines[i], open.char, open.len)) {
      if (i !== lines.length - 1) return null;
      const lang = open.info.trim().split(/\s+/)[0] ?? "";
      return { lang, body: lines.slice(1, i).join("\n") };
    }
  }
  return null;
}

function isSafeArtifactPath(path: string): boolean {
  if (!path) return false;
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  if (/%2e|%2f|%5c/i.test(path)) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
    if (/[.\s]$/.test(part)) return false;
  }
  return true;
}

function slugify(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "output"
  );
}

export interface InferredFile {
  filename: string;
  language: string;
  isCode: boolean;
}

export interface ArtifactFile {
  path: string;
  content: string;
  language: string;
}

/** Parse the strict ### filename + fenced block format emitted by the merger. */
export function parseFinalArtifact(artifact: string): ArtifactFile[] {
  if (!artifact) return [];
  const lines = artifact.split(/\r?\n/);
  const files: ArtifactFile[] = [];
  const indexByPath = new Map<string, number>();
  let outerFence: OpenFence | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Ignore headings that appear inside unrelated fenced blocks.
    if (outerFence) {
      if (isCloseFence(line, outerFence.char, outerFence.len)) {
        outerFence = null;
      }
      continue;
    }

    const heading = line.match(/^### (.+)$/);
    if (heading && i + 1 < lines.length) {
      const open = matchOpenFence(lines[i + 1]);
      if (open) {
        let closeIdx = -1;
        for (let j = i + 2; j < lines.length; j++) {
          if (isCloseFence(lines[j], open.char, open.len)) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          const path = heading[1].trim().replace(/\\/g, "/");
          if (isSafeArtifactPath(path)) {
            const lang = open.info.trim().split(/\s+/)[0] || "text";
            const entry: ArtifactFile = {
              path,
              content: lines.slice(i + 2, closeIdx).join("\n"),
              language: lang,
            };
            const key = path.toLowerCase();
            const existing = indexByPath.get(key);
            if (existing !== undefined) {
              files[existing] = entry;
            } else {
              indexByPath.set(key, files.length);
              files.push(entry);
            }
          }
          i = closeIdx;
          continue;
        }
      }
    }

    const standaloneFence = matchOpenFence(line);
    if (standaloneFence) {
      outerFence = standaloneFence;
    }
  }

  return files;
}

export function inferFilename(label: string, content: string): InferredFile {
  // 1. Respect an explicit known filename extension before any heuristic
  //    (so e.g. api_guide.md or icon.svg never gets rewritten by LABEL_HINTS).
  const extensionMatch = label.match(/\.([a-z0-9]+)$/i);
  if (extensionMatch) {
    const extension = extensionMatch[1].toLowerCase();
    if (Object.hasOwn(EXT_TO_LANG, extension)) {
      return {
        filename: label,
        language: EXT_TO_LANG[extension],
        isCode: !NON_CODE_EXTS.has(extension),
      };
    }
  }

  // 2. Only treat a fence language as the file type when the entire trimmed
  //    output is one single fenced block (not prose with a snippet inside).
  const singleFence = parseSingleFence(content);
  if (singleFence) {
    const lang = singleFence.lang.toLowerCase();
    if (Object.hasOwn(FENCE_LANG_TO_EXT, lang)) {
      const ext = FENCE_LANG_TO_EXT[lang];
      return {
        filename: `${slugify(label)}.${ext}`,
        language: lang,
        isCode: !NON_CODE_EXTS.has(ext),
      };
    }
  }

  // 3. Fall back to matching the specialist's label against common role names.
  for (const hint of LABEL_HINTS) {
    if (hint.pattern.test(label)) {
      return { filename: `${hint.base}.${hint.ext}`, language: hint.lang, isCode: true };
    }
  }

  // 4. Default: treat as a markdown document, rendered with ReactMarkdown as before.
  return { filename: `${slugify(label)}.md`, language: "markdown", isCode: false };
}

// Strips a single leading/trailing fenced code block wrapper (```lang ... ```)
// so a code file's raw content can be shown directly in a line-numbered
// viewer instead of inside a markdown-rendered fence.
export function stripCodeFence(content: string): string {
  const single = parseSingleFence(content);
  return single ? single.body : content;
}