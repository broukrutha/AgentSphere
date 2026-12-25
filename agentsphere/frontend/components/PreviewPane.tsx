"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileWarning } from "lucide-react";

import Markdown from "./Markdown";
import { ext, inlineAssets, kindOf, parseCsv, type Kind, type PreviewFile } from "@/lib/preview";

export type { PreviewFile };

const MAX_CSV_ROWS = 500;

export default function PreviewPane({ files }: { files: PreviewFile[] }) {
  const [selected, setSelected] = useState("");
  const filesKey = useMemo(() => files.map((f) => f.path).join("\0"), [files]);

  useEffect(() => {
    setSelected("");
  }, [filesKey]);

  const current =
    files.find((f) => f.path === selected) ??
    files.find((f) => kindOf(f) === "html") ??
    files[0];

  const kind: Kind = current ? kindOf(current) : "none";

  const htmlDoc = useMemo(
    () => (kind === "html" && current ? inlineAssets(current.content, files) : ""),
    [kind, current, files]
  );

  const csvData = useMemo(() => {
    if (kind !== "csv" || !current) return { head: [] as string[], body: [] as string[][], totalRows: 0, truncated: false };
    const allRows = parseCsv(current.content, ext(current.path) === "tsv" ? "\t" : ",");
    const truncated = allRows.length > MAX_CSV_ROWS;
    const shown = truncated ? allRows.slice(0, MAX_CSV_ROWS) : allRows;
    const [head = [], ...body] = shown;
    return { head, body, totalRows: allRows.length, truncated };
  }, [kind, current]);

  const jsonData = useMemo(() => {
    if (kind !== "json" || !current) return { text: "", valid: true };
    try {
      return { text: JSON.stringify(JSON.parse(current.content), null, 2), valid: true };
    } catch {
      return { text: current.content, valid: false };
    }
  }, [kind, current]);

  if (!current) return null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {files.length > 1 && (
        <select
          aria-label="Preview file"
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

      <div className="min-h-0 flex-1 overflow-y-auto">
        {kind === "html" && (
          <iframe
            title={`Preview of ${current.path}`}
            srcDoc={htmlDoc}
            // No allow-same-origin, allow-forms, or allow-popups: generated code
            // runs strictly isolated from this app's cookies, storage, DOM, and navigation.
            sandbox="allow-scripts"
            className="h-full min-h-[240px] w-full rounded-lg border border-border bg-white"
          />
        )}

        {kind === "svg" && (
          <div className="flex h-full items-center justify-center overflow-auto rounded-lg border border-border bg-white p-4">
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
          <div className="h-full overflow-auto rounded-lg border border-border bg-white/80 p-4">
            <Markdown>{current.content}</Markdown>
          </div>
        )}

        {kind === "csv" && (
          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-white/80">
            {csvData.truncated && (
              <div className="flex shrink-0 items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] font-medium text-[#92400e]" role="status">
                <AlertTriangle size={12} aria-hidden="true" />
                Showing first {MAX_CSV_ROWS} of {csvData.totalRows.toLocaleString()} rows.
              </div>
            )}
            {csvData.totalRows === 0 ? (
              <div className="flex flex-1 items-center justify-center p-4 text-xs text-gray-600">
                This file contains no rows to preview.
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-gray-100 text-gray-700">
                    <tr>
                      {csvData.head.map((cell, i) => (
                        <th key={i} scope="col" className="px-3 py-2 font-semibold">
                          {cell}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {csvData.body.map((r, i) => (
                      <tr key={i}>
                        {r.map((cell, j) => (
                          <td key={j} className="px-3 py-1.5 font-mono text-gray-700">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {kind === "json" && (
          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-white/80">
            {!jsonData.valid && (
              <div className="flex shrink-0 items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] font-medium text-[#92400e]" role="alert">
                <AlertTriangle size={12} aria-hidden="true" />
                Invalid JSON — displaying raw text.
              </div>
            )}
            <pre
              tabIndex={0}
              className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs text-gray-800 focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
            >
              {jsonData.text}
            </pre>
          </div>
        )}

        {kind === "none" && (
          <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-center text-gray-600">
            <FileWarning size={26} className="text-gray-500" aria-hidden="true" />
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