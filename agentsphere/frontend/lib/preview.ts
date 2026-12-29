// Pure helpers behind PreviewPane: what a file can be previewed as, and how a
// multi-file site is flattened so the sandboxed iframe can render it.

export interface PreviewFile {
  path: string;
  content: string;
  language: string;
}

export type Kind = "html" | "svg" | "markdown" | "csv" | "json" | "none";

export const ext = (path: string) => (path.split(".").pop() || "").toLowerCase();

export function kindOf(file: PreviewFile): Kind {
  const e = ext(file.path);
  if (e === "html" || e === "htm") return "html";
  if (e === "svg") return "svg";
  if (e === "md" || e === "markdown") return "markdown";
  if (e === "csv" || e === "tsv") return "csv";
  if (e === "json") return "json";
  const lang = file.language.toLowerCase();
  if (lang === "html") return "html";
  if (lang === "markdown") return "markdown";
  const head = file.content.trimStart().slice(0, 15).toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "html";
  return "none";
}

// Resolve against the HTML document first. A bare filename is only a
// usable fallback for older, flattened results if it is unambiguous.
export function resolve(files: PreviewFile[], ref: string, documentPath = "") {
  const clean = ref.trim().split(/[?#]/)[0];
  if (!clean || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)) return;
  const parts = clean.startsWith("/") ? [] : documentPath.split("/").slice(0, -1);
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  const path = parts.join("/");
  const exact = files.find((file) => file.path === path);
  if (exact || clean.startsWith("/") || documentPath) return exact;
  const matches = files.filter((file) => file.path.endsWith("/" + path));
  return matches.length === 1 ? matches[0] : undefined;
}

// Multi-file sites: inline local CSS/JS so the sandboxed iframe can render
// them (it has no way to fetch sibling files).
export function inlineAssets(html: string, files: PreviewFile[], documentPath = ""): string {
  return html
    .replace(/<link\b[^>]*href=["']([^"']+\.css[^"']*)["'][^>]*>/gi, (tag, href: string) => {
      if (/^(https?:)?\/\//i.test(href)) return tag;
      const file = resolve(files, href, documentPath);
      return file ? `<style>\n${file.content}\n</style>` : tag;
    })
    .replace(
      /<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
      (tag, src: string) => {
        if (/^(https?:)?\/\//i.test(src)) return tag;
        const file = resolve(files, src, documentPath);
        return file
          ? `<script>\n${file.content.replace(/<\/script>/gi, "<\\/script>")}\n</script>`
          : tag;
      }
    );
}

export function parseCsv(text: string, delimiter: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      if (rows.length >= maxRows) return rows;
      row = [];
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
