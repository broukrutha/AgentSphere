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

// Find a sibling file referenced by a relative path in the HTML.
export function resolve(files: PreviewFile[], ref: string) {
  const clean = ref.split(/[?#]/)[0].replace(/^\.?\//, "");
  const base = clean.split("/").pop();
  return files.find(
    (f) => f.path === clean || f.path.endsWith("/" + clean) || f.path.split("/").pop() === base
  );
}

// Multi-file sites: inline local CSS/JS so the sandboxed iframe can render
// them (it has no way to fetch sibling files).
export function inlineAssets(html: string, files: PreviewFile[]): string {
  return html
    .replace(/<link\b[^>]*href=["']([^"']+\.css[^"']*)["'][^>]*>/gi, (tag, href: string) => {
      if (/^(https?:)?\/\//i.test(href)) return tag;
      const file = resolve(files, href);
      return file ? `<style>\n${file.content}\n</style>` : tag;
    })
    .replace(
      /<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
      (tag, src: string) => {
        if (/^(https?:)?\/\//i.test(src)) return tag;
        const file = resolve(files, src);
        return file
          ? `<script>\n${file.content.replace(/<\/script>/gi, "<\\/script>")}\n</script>`
          : tag;
      }
    );
}

export function parseCsv(text: string, delimiter: string): string[][] {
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
      row = [];
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
