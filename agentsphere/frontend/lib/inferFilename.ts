// Purely cosmetic helper: guesses a display filename + syntax-highlighting
// language for a specialist's output, since the backend currently sends a
// label + markdown string, not a real filename. Never persisted, never sent
// back to the backend — used only to decide what OutputPanel renders.

const LABEL_HINTS: { pattern: RegExp; base: string; ext: string; lang: string }[] = [
  { pattern: /schema|database|migration.*sql|sql/i, base: "schema", ext: "sql", lang: "sql" },
  { pattern: /migration|migrate/i, base: "migration", ext: "js", lang: "javascript" },
  { pattern: /react|component|frontend|ui/i, base: "component", ext: "tsx", lang: "tsx" },
  { pattern: /api|server|backend|route/i, base: "server", ext: "ts", lang: "typescript" },
  { pattern: /config|settings/i, base: "config", ext: "json", lang: "json" },
  { pattern: /test|spec/i, base: "test", ext: "ts", lang: "typescript" },
  { pattern: /style|css/i, base: "styles", ext: "css", lang: "css" },
  { pattern: /python|script/i, base: "script", ext: "py", lang: "python" },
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
};

function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "output";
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

// Same rules as the backend's safe_relative_path(): the export endpoint
// refuses anything else, so such files are never offered for export.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes(":") || CONTROL_CHARS.test(path)) return false;
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.length > 16 || parts.join("/").length > 240) return false;
  return parts.every(
    (part) => part !== ".." && !WINDOWS_RESERVED.test(part.split(".")[0]) && part === part.replace(/[ .]+$/, "")
  );
}

/** Parse the strict ### filename + fenced block format emitted by the merger. */
export function parseFinalArtifact(artifact: string): ArtifactFile[] {
  const files: ArtifactFile[] = [];
  const pattern = /^### ([^\r\n]+)\r?\n```([^\r\n]*)\r?\n([\s\S]*?)\r?\n```\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(artifact)) !== null) {
    const path = match[1].trim().replace(/\\/g, "/");
    if (!isSafeRelativePath(path)) continue;
    files.push({ path, content: match[3], language: match[2].trim() || "text" });
  }
  return files;
}

export function inferFilename(label: string, content: string): InferredFile {
  // 1. Look for a fenced code block's language hint first — most reliable signal.
  const fenceMatch = content.match(/```(\w+)/);
  if (fenceMatch) {
    const lang = fenceMatch[1].toLowerCase();
    const ext = FENCE_LANG_TO_EXT[lang];
    if (ext) {
      return { filename: `${slugify(label)}.${ext}`, language: lang, isCode: true };
    }
  }

  const extensionMatch = label.match(/\.([a-z0-9]+)$/i);
  if (extensionMatch) {
    const extension = extensionMatch[1].toLowerCase();
    const language = Object.entries(FENCE_LANG_TO_EXT).find(([, ext]) => ext === extension)?.[0];
    if (language) {
      return { filename: label, language, isCode: true };
    }
  }

  // 2. Fall back to matching the specialist's label against common role names.
  for (const hint of LABEL_HINTS) {
    if (hint.pattern.test(label)) {
      return { filename: `${hint.base}.${hint.ext}`, language: hint.lang, isCode: true };
    }
  }

  // 3. Default: treat as a markdown document, rendered with ReactMarkdown as before.
  return { filename: `${slugify(label)}.md`, language: "markdown", isCode: false };
}

// Strips a single leading/trailing fenced code block wrapper (```lang ... ```)
// so a code file's raw content can be shown directly in a line-numbered
// viewer instead of inside a markdown-rendered fence.
export function stripCodeFence(content: string): string {
  const match = content.match(/^```\w*\n([\s\S]*?)\n?```\s*$/);
  return match ? match[1] : content;
}