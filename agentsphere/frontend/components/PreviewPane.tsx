"use client";

import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { FileWarning } from "lucide-react";

export interface PreviewFile {
  path: string;
  content: string;
  language: string;
}

type Kind = "html" | "svg" | "markdown" | "csv" | "json" | "none";

const ext = (path: string) => (path.split(".").pop() || "").toLowerCase();

function kindOf(file: PreviewFile): Kind {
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
function resolve(files: PreviewFile[], ref: string) {
  const clean = ref.split(/[?#]/)[0].replace(/^\.?\//, "");
  const base = clean.split("/").pop();
  return files.find(
    (f) => f.path === clean || f.path.endsWith("/" + clean) || f.path.split("/").pop() === base
  );
}

// Multi-file sites: inline local CSS/JS so the sandboxed iframe can render
// them (it has no way to fetch sibling files).
function inlineAssets(html: string, files: PreviewFile[]): string {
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

function parseCsv(text: string, delimiter: string): string[][] {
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

export default function PreviewPane({ files }: { files: PreviewFile[] }) {
  const [selected, setSelected] = useState("");

  const current =
    files.find((f) => f.path === selected) ??
    files.find((f) => kindOf(f) === "html") ??
    files[0];

  const kind: Kind = current ? kindOf(current) : "none";

  const htmlDoc = useMemo(
    () => (kind === "html" && current ? inlineAssets(current.content, files) : ""),
    [kind, current, files]
  );

  if (!current) return null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {files.length > 1 && (
        <select
          value={current.path}
          onChange={(event) => setSelected(event.target.value)}
          className="field !w-auto max-w-full self-start !py-1.5 font-mono text-xs"
        >
          {files.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </select>
      )}

      <div className="min-h-0 flex-1">
        {kind === "html" && (
          <iframe
            title={`Preview of ${current.path}`}
            srcDoc={htmlDoc}
            // No allow-same-origin: generated code runs, but is isolated
            // from this app's cookies, storage and DOM.
            sandbox="allow-scripts allow-forms allow-popups"
            className="h-full w-full rounded-lg border border-border bg-white"
          />
        )}

        {kind === "svg" && (
          <div className="flex h-full items-center justify-center overflow-auto rounded-lg border border-border bg-white p-4">
            {/* <img> never executes scripts inside the SVG; next/image cannot
                optimise a generated data: URL, so a plain <img> is intended. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              alt={current.path}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.content)}`}
              className="max-h-full max-w-full"
            />
          </div>
        )}

        {kind === "markdown" && (
          <div className="h-full overflow-auto rounded-lg border border-border bg-white/80 p-4">
            <article className="prose prose-sm max-w-none text-gray-800 prose-headings:text-gray-900 prose-a:text-purple-600 prose-code:text-purple-700">
              <ReactMarkdown>{current.content}</ReactMarkdown>
            </article>
          </div>
        )}

        {kind === "csv" && (
          <div className="h-full overflow-auto rounded-lg border border-border bg-white/80">
            {(() => {
              const rows = parseCsv(current.content, ext(current.path) === "tsv" ? "\t" : ",").slice(0, 500);
              const [head, ...body] = rows;
              return (
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-gray-100 text-gray-600">
                    <tr>
                      {(head ?? []).map((cell, i) => (
                        <th key={i} className="px-3 py-2 font-semibold">{cell}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {body.map((r, i) => (
                      <tr key={i}>
                        {r.map((cell, j) => (
                          <td key={j} className="px-3 py-1.5 font-mono text-gray-700">{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })()}
          </div>
        )}

        {kind === "json" && (
          <pre className="h-full overflow-auto rounded-lg border border-border bg-white/80 p-4 font-mono text-xs text-gray-800">
            {(() => {
              try {
                return JSON.stringify(JSON.parse(current.content), null, 2);
              } catch {
                return current.content;
              }
            })()}
          </pre>
        )}

        {kind === "none" && (
          <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-center text-gray-500">
            <FileWarning size={26} className="text-gray-400" />
            <p className="text-[12.5px]">
              No visual preview for <span className="font-mono">.{ext(current.path) || "txt"}</span> files.
              <br />
              Switch to Code to view it.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}