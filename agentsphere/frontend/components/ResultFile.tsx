"use client";

import { useMemo, useState } from "react";
import { FileText } from "lucide-react";
import type { ArtifactFile } from "@/lib/inferFilename";
import { lineChanges } from "@/lib/lineDiff";
import type { compareFiles } from "@/lib/resultHistory";
import CopyButton from "./CopyButton";

type Row = ReturnType<typeof compareFiles>[number];

export default function ResultFile({ row }: { row: Row }) {
  const { file, latest, path, status } = row;
  const [open, setOpen] = useState(false);
  return (
    <details className="rounded-xl border border-line open:bg-surface-raised"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer px-3 py-3 text-sm">
        <span className="inline-flex w-[90%] items-center gap-2 align-middle">
          <FileText size={15} aria-hidden className="shrink-0 text-ink-muted" />
          <span className="min-w-0 flex-1 break-all font-mono text-[13px]">{path}</span>
          <span className={status === "Changed" ? "font-semibold text-accent-fg" : "text-ink-muted"}>{status}</span>
        </span>
      </summary>
      {open && (file && latest && status === "Changed" ? (
        <Comparison saved={file} current={latest} />
      ) : file ? (
        <Source label="Saved" file={file} />
      ) : latest ? (
        <Source label="Current" file={latest} />
      ) : null)}
    </details>
  );
}

function Comparison({ saved, current }: { saved: ArtifactFile; current: ArtifactFile }) {
  const [both, setBoth] = useState(false);
  const changes = useMemo(() => lineChanges(saved.content, current.content), [saved.content, current.content]);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line px-3 py-2 text-xs">
        {changes ? (
          <>
            <p className="flex flex-wrap gap-x-3 gap-y-1 font-medium tabular-nums">
              <span className="text-ink-muted">Saved → Current</span>
              <span className="text-status-stable-fg">+{changes.added} added</span>
              <span className="text-status-error-fg">−{changes.removed} removed</span>
            </p>
            <button type="button" className="min-h-9 font-semibold text-accent-fg hover:underline"
              onClick={() => setBoth(!both)}>
              {both ? "Show changes" : "Show both files"}
            </button>
          </>
        ) : <p className="text-ink-muted">This change is too large for an inline comparison. Both versions are below.</p>}
      </div>
      {changes && !both ? (
        <div role="region" aria-label={`Changes in ${saved.path}`} tabIndex={0}
          className="mb-3 max-h-[45vh] overflow-auto border-y border-line bg-surface-sunken font-mono text-xs leading-5">
          {changes.rows.map((row, i) => row.kind === "gap" ? (
            <p key={i} className="border-y border-line bg-surface-raised py-1 text-center font-sans text-ink-muted">
              {row.count} unchanged lines
            </p>
          ) : (
            <div key={i} className={`flex py-0.5 ${row.kind === "added" ? "bg-status-stable-soft"
              : row.kind === "removed" ? "bg-status-error-soft" : ""}`}>
              <span aria-hidden className="w-[5ch] shrink-0 select-none text-right text-ink-muted">{row.saved}</span>
              <span aria-hidden className="w-[5ch] shrink-0 select-none text-right text-ink-muted">{row.current}</span>
              <span aria-hidden className="w-6 shrink-0 select-none text-center font-bold">
                {row.kind === "added" ? "+" : row.kind === "removed" ? "−" : ""}
              </span>
              <span className="sr-only">
                {row.kind === "added" ? `Added at line ${row.current}` : row.kind === "removed" ? `Removed from line ${row.saved}` : "Unchanged"}{" "}
              </span>
              <code className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3">{row.text}
                {row.ending && <span className="ml-2 font-sans italic text-ink-muted">{row.ending}</span>}
              </code>
            </div>
          ))}
        </div>
      ) : (
        <>
          <Source label="Saved" file={saved} />
          <Source label="Current" file={current} />
        </>
      )}
    </>
  );
}

function Source({ label, file }: { label: string; file: ArtifactFile }) {
  return (
    <div className="border-t border-line px-3 pb-3">
      <div className="flex items-center justify-between text-xs font-semibold text-ink-muted">
        {label}<CopyButton label={`${label} ${file.path}`} text={file.content} />
      </div>
      <pre tabIndex={0} role="region" aria-label={`${label} ${file.path}`}
        className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-sunken p-3 font-mono text-xs leading-relaxed">{file.content}</pre>
    </div>
  );
}
