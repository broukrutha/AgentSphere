// Pure helpers behind PreviewPane: what a file can be previewed as, and how a
// multi-file site is flattened so the sandboxed iframe can render it.

export interface PreviewFile {
  path: string;
  content: string;
  language: string;
}

export type Kind = "html" | "svg" | "markdown" | "csv" | "json" | "none";

const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;

function escapeStyleContent(css: string): string {
  return css.replace(/<\/style(?=[\s/>])/gi, "<\\/style");
}

function escapeScriptContent(js: string): string {
  return js.replace(/<\/script(?=[\s/>])/gi, "<\\/script");
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = attrs.match(re);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function isRemoteOrSchemeUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(?:https?:)?\/\//i.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

function extractSafeScriptAttrs(attrs: string): string {
  const kept: string[] = [];
  const typeVal = readAttr(attrs, "type");
  if (typeVal !== undefined && /^[a-z0-9/+.-]+$/i.test(typeVal.trim())) {
    kept.push(`type="${typeVal.trim()}"`);
  }
  const charsetVal = readAttr(attrs, "charset");
  if (charsetVal !== undefined && /^[a-z0-9_-]+$/i.test(charsetVal.trim())) {
    kept.push(`charset="${charsetVal.trim()}"`);
  }
  if (/(?:^|\s)defer(?:\s|=|$)/i.test(attrs)) kept.push("defer");
  if (/(?:^|\s)async(?:\s|=|$)/i.test(attrs)) kept.push("async");
  if (/(?:^|\s)nomodule(?:\s|=|$)/i.test(attrs)) kept.push("nomodule");
  return kept.length ? ` ${kept.join(" ")}` : "";
}

function injectCspMeta(html: string): string {
  let injected = false;
  const withHead = html.replace(/<!--[\s\S]*?-->|<head\b[^>]*>/gi, (match) => {
    if (injected || match.startsWith("<!--")) return match;
    injected = true;
    return `${match}\n${CSP_META}`;
  });
  if (injected) return withHead;

  const doctype = html.match(/^\s*<!doctype[^>]*>/i);
  if (doctype) {
    const end = doctype[0].length;
    return `${html.slice(0, end)}\n${CSP_META}\n${html.slice(end)}`;
  }
  return `${CSP_META}\n${html}`;
}

export const ext = (path: string): string => {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  if (dot <= slash || dot === path.length - 1) return "";
  return path.slice(dot + 1).toLowerCase();
};

export function kindOf(file: PreviewFile): Kind {
  const e = ext(file.path);
  if (e === "html" || e === "htm") return "html";
  if (e === "svg") return "svg";
  if (e === "md" || e === "markdown") return "markdown";
  if (e === "csv" || e === "tsv") return "csv";
  if (e === "json") return "json";
  const lang = file.language.toLowerCase();
  if (lang === "html") return "html";
  if (lang === "svg") return "svg";
  if (lang === "markdown" || lang === "md") return "markdown";
  const head = file.content.trimStart().slice(0, 64).toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "html";
  if (head.startsWith("<svg") || /^<\?xml[^>]*\?>\s*<svg/.test(head)) return "svg";
  return "none";
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function normalizeRef(ref: string, basePath?: string): string | null {
  const stripped = ref.split(/[?#]/)[0].trim().replace(/\\/g, "/");
  if (!stripped) return null;
  const isRootRelative = stripped.startsWith("/");
  const stack: string[] = [];
  if (!isRootRelative && basePath) {
    const baseParts = normalizePath(basePath).split("/");
    baseParts.pop();
    for (const part of baseParts) {
      if (part && part !== ".") stack.push(part);
    }
  }
  for (const part of stripped.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      else if (basePath) return null;
      continue;
    }
    stack.push(part);
  }
  return stack.join("/");
}

// Find a sibling file referenced by a relative path in the HTML using
// 3 precedence passes: exact path -> suffix match -> basename match.
export function resolve(files: PreviewFile[], ref: string, basePath?: string) {
  const target = normalizeRef(ref, basePath);
  if (!target) return undefined;
  const exact = files.find((f) => normalizePath(f.path) === target);
  if (exact) return exact;
  const suffix = files.find((f) => normalizePath(f.path).endsWith("/" + target));
  if (suffix) return suffix;
  const base = target.split("/").pop();
  if (!base) return undefined;
  return files.find((f) => normalizePath(f.path).split("/").pop() === base);
}

// Multi-file sites: inline local CSS/JS so the sandboxed iframe can render
// them (it has no way to fetch sibling files) and enforce a strict CSP.
export function inlineAssets(html: string, files: PreviewFile[], htmlPath?: string): string {
  const inlined = html.replace(
    /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>|<link\b([^>]*)>/gi,
    (match, scriptAttrs?: string, _scriptBody?: string, linkAttrs?: string) => {
      if (match.startsWith("<!--")) return match;

      if (linkAttrs !== undefined) {
        const rel = (readAttr(linkAttrs, "rel") ?? "").toLowerCase().split(/\s+/);
        if (!rel.includes("stylesheet")) return match;
        const href = readAttr(linkAttrs, "href");
        if (!href || isRemoteOrSchemeUrl(href)) return match;
        const file = resolve(files, href, htmlPath);
        return file ? `<style>\n${escapeStyleContent(file.content)}\n</style>` : match;
      }

      if (scriptAttrs !== undefined) {
        const src = readAttr(scriptAttrs, "src");
        if (!src || isRemoteOrSchemeUrl(src)) return match;
        const file = resolve(files, src, htmlPath);
        if (!file) return match;
        const safeAttrs = extractSafeScriptAttrs(scriptAttrs);
        return `<script${safeAttrs}>\n${escapeScriptContent(file.content)}\n</script>`;
      }

      return match;
    }
  );
  return injectCspMeta(inlined);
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
    } else if (c === '"' && cell === "") quoted = true;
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
