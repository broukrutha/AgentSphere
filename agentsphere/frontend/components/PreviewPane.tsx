"use client";

import { useMemo, useState } from "react";
import { FileWarning } from "lucide-react";

import Markdown from "./Markdown";
import { ext, inlineAssets, kindOf, parseCsv, type Kind, type PreviewFile } from "@/lib/preview";

export type { PreviewFile };

export default function PreviewPane({ files }: { files: PreviewFile[] }) {
  const [selected, setSelected] = useState("");

  const current =
    files.find((f) => f.path === selected) ??
    files.find((f) => kindOf(f) === "html") ??
    files[0];

  const kind: Kind = current ? kindOf(current) : "none";

  const htmlDoc = useMemo(
    () => (kind === "html" && current ? inlineAssets(current.content, files, current.path) : ""),
    [kind, current, files]
  );

  if (!current) return null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {files.length > 1 && (
        <select
          value={current.path}
          onChange={(event) => setSelected(event.target.value)}
          aria-label="File to preview"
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
            className="h-full w-full rounded-[10px] border border-line bg-white"
          />
        )}

        {kind === "svg" && (
          <div className="flex h-full items-center justify-center overflow-auto rounded-[10px] border border-line bg-white p-4">
            {/* <img> never executes scripts inside the SVG; next/image cannot
                optimise a data: URL, so the plain element is intended. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              alt={current.path}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.content)}`}
              className="max-h-full max-w-full"
            />
          </div>
        )}

        {kind === "markdown" && (
          <div className="h-full overflow-auto rounded-[10px] border border-line p-4" tabIndex={0} role="region" aria-label={current.path}>
            <Markdown>{current.content}</Markdown>
          </div>
        )}

        {kind === "csv" && (
          <div className="h-full overflow-auto rounded-[10px] border border-line" tabIndex={0} role="region" aria-label={current.path}>
            {(() => {
              const rows = parseCsv(current.content, ext(current.path) === "tsv" ? "\t" : ",", 501);
              const [head, ...body] = rows.slice(0, 500);
              return (
                <table className="w-full text-left text-xs">
                  {rows.length > 500 && <caption className="p-2 text-left text-ink-muted">Preview limited to the first 500 rows. Export for the full file.</caption>}
                  <thead className="sticky top-0 bg-surface-sunken text-ink-soft">
                    <tr>
                      {(head ?? []).map((cell, i) => (
                        <th key={i} className="px-3 py-2 font-semibold">{cell}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {body.map((r, i) => (
                      <tr key={i}>
                        {r.map((cell, j) => (
                          <td key={j} className="px-3 py-1.5 font-mono text-ink-soft">{cell}</td>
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
          <pre tabIndex={0} className="h-full overflow-auto rounded-[10px] border border-line bg-surface-raised p-4 font-mono text-xs text-ink-soft">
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
          <div className="flex h-full flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed border-line-strong p-6 text-center text-ink-muted">
            <FileWarning size={24} aria-hidden />
            <p className="text-[13px]">
              No visual preview for <span className="font-mono">.{ext(current.path) || "txt"}</span> files. Switch to Code to
              read it.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
