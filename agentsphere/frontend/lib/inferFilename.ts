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

const FILE_BLOCK = /^### ([^\r\n]+)\r?\n(`{3,})([^`\r\n]*)\r?\n([\s\S]*?)\r?\n\2[ \t]*\r?$/gm;

/** Parse the strict ### filename + fenced block format emitted by the merger. */
export function parseFinalArtifact(artifact: string): ArtifactFile[] {
  const files: ArtifactFile[] = [];
  for (const match of artifact.matchAll(FILE_BLOCK)) {
    const path = match[1].trim().replace(/\\/g, "/");
    if (!path || /^[a-z]:/i.test(path) || path.includes("\0") || path.split("/").some((part) => !part || part === ".." || part === ".")) continue;
    files.push({ path, content: match[4], language: match[3].trim() || "text" });
  }
  return files;
}

/** Whatever the merger wrote around the files, so showing files loses nothing. */
export function artifactProse(artifact: string): string {
  return artifact.replace(FILE_BLOCK, "").trim();
}

export function inferFilename(label: string, content: string): InferredFile {
  // 1. The label already is a filename: its extension decides.
  const extension = label.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (extension === "md" || extension === "markdown") {
    return { filename: label, language: "markdown", isCode: false };
  }
  if (extension) {
    const language = Object.entries(FENCE_LANG_TO_EXT).find(([, ext]) => ext === extension)?.[0];
    return { filename: label, language: language ?? "text", isCode: true };
  }

  // 2. The whole answer is one fenced block: it is that kind of file. Prose
  // that merely contains a snippet (a review, a plan) stays a document.
  const lang = stripCodeFence(content) !== content ? content.match(/^```(\w+)/)?.[1].toLowerCase() : undefined;
  if (lang && FENCE_LANG_TO_EXT[lang]) {
    return { filename: `${slugify(label)}.${FENCE_LANG_TO_EXT[lang]}`, language: lang, isCode: true };
  }

  // 3. Fall back to matching the specialist's label against common role names.
  if (!content.includes("```")) {
    for (const hint of LABEL_HINTS) {
      if (hint.pattern.test(label)) {
        return { filename: `${hint.base}.${hint.ext}`, language: hint.lang, isCode: true };
      }
    }
  }

  // 4. Default: a markdown document.
  return { filename: `${slugify(label)}.md`, language: "markdown", isCode: false };
}

// Strips a single leading/trailing fenced code block wrapper (```lang ... ```)
// so a code file's raw content can be shown directly in a line-numbered
// viewer instead of inside a markdown-rendered fence.
export function stripCodeFence(content: string): string {
  const match = content.match(/^```\w*\n([\s\S]*?)\n?```\s*$/);
  // Several blocks in a row also start and end with a fence.
  return match && !/^```/m.test(match[1]) ? match[1] : content;
}
