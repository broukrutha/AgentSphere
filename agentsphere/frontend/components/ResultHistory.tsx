"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, ChevronRight, Clock3, Download, FileText, GitFork, History, X } from "lucide-react";
import { fetchJson, reasonOf } from "@/lib/api";
import { parseFinalArtifact, type ArtifactFile } from "@/lib/inferFilename";
import { compareFiles, type ResultPage, type ResultSummary, type SavedResult } from "@/lib/resultHistory";
import { fullDate, timeAgo } from "@/lib/time";
import CopyButton from "./CopyButton";
import LoadError from "./LoadError";

interface Props {
  workspaceId: string;
  workspaceName: string;
  current: ArtifactFile[] | null;
  onClose: () => void;
  onCopy: (id: string, name: string) => void;
  onExport: (files: ArtifactFile[]) => void;
}

export default function ResultHistory({ workspaceId, workspaceName, current, onClose, onCopy, onExport }: Props) {
  const url = `/workspace/${encodeURIComponent(workspaceId)}/results`;
  const [items, setItems] = useState<ResultSummary[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [page, setPage] = useState<{ before?: string }>({});
  const [selected, setSelected] = useState<ResultSummary | null>(null);
  const [result, setResult] = useState<SavedResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const previous = useRef<string>("");
  const loaded = useRef<typeof page>();

  useEffect(() => {
    if (!selected && loaded.current === page) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    const opts = { signal, cache: "no-store" as const };
    const request = selected
      ? fetchJson<SavedResult>(`${url}/${encodeURIComponent(selected.id)}`, "Could not open the result", opts)
          .then((data) => { if (!signal.aborted) setResult(data); })
      : fetchJson<ResultPage>(url + (page.before ? `?before=${encodeURIComponent(page.before)}` : ""), "Could not load results", opts)
          .then((data) => {
            if (signal.aborted) return;
            loaded.current = page;
            setItems((list) => page.before ? [...list, ...data.items] : data.items);
            setNext(data.next);
          });
    request.catch((err) => { if (!signal.aborted) setError(reasonOf(err)); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [page, selected, url]);

  useEffect(() => {
    if (selected) back.current?.focus();
    else if (previous.current) document.getElementById(previous.current)?.focus();
  }, [selected]);

  const files = useMemo(() => parseFinalArtifact(result?.artifact ?? ""), [result]);
  const rows = useMemo(() => compareFiles(files, current), [files, current]);

  const openCopy = async () => {
    if (!result || busy) return;
    setBusy(true);
    setError("");
    try {
      const copy = await fetchJson<{ workspace_id: string; name: string }>(
        `${url}/${encodeURIComponent(result.id)}/copy`, "Could not copy the result", { method: "POST" }
      );
      onCopy(copy.workspace_id, copy.name);
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3">
        {selected ? (
          <button ref={back} type="button" className="icon-btn" aria-label="All saved results" disabled={busy}
            onClick={() => { setSelected(null); setResult(null); setError(""); }}>
            <ArrowLeft size={18} aria-hidden />
          </button>
        ) : (
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-fg">
            <History size={20} aria-hidden />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold">{selected ? "Saved result" : "Result history"}</h2>
          <p className="truncate text-sm text-ink-muted">{workspaceName}</p>
        </div>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close history"><X size={20} aria-hidden /></button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6" key={selected?.id ?? "list"}>
        {!selected && items.length > 0 && (
          <ol className="space-y-2">
            {items.map((item, index) => (
              <li key={item.id}>
                <button id={`history-${item.id}`} type="button" className="group flex w-full items-center gap-3 rounded-2xl border border-line p-4 text-left transition-colors hover:border-accent hover:bg-surface-raised"
                  onClick={(event) => {
                    previous.current = event.currentTarget.id;
                    setLoading(true);
                    setSelected(item);
                  }}>
                  <span className="min-w-0 flex-1">
                    <span className="mb-2 flex flex-wrap items-center gap-2 text-xs font-medium text-ink-muted">
                      <Clock3 size={14} aria-hidden />
                      <time dateTime={item.created_at} title={fullDate(item.created_at)}>{timeAgo(item.created_at)}</time>
                      {index === 0 && <span className="rounded-md bg-accent-soft px-2 py-1 font-semibold text-accent-fg">Latest</span>}
                    </span>
                    <span className="line-clamp-2 break-words text-[16px] font-semibold">{item.prompt || "Saved result"}</span>
                    <span className="mt-2 block text-sm text-ink-muted">
                      {item.mode === "modifier" ? "Refinement" : item.mode === "creator" ? "Full run" : "Copy"} · {(item.tokens ?? 0).toLocaleString()} tokens
                    </span>
                  </span>
                  <ChevronRight size={18} className="shrink-0 text-ink-muted group-hover:text-accent-fg" aria-hidden />
                </button>
              </li>
            ))}
          </ol>
        )}
        {!selected && !loading && !error && (items.length === 0 ? (
          <div className="mx-auto max-w-xs py-12 text-center">
            <History size={32} className="mx-auto mb-4 text-accent-fg" aria-hidden />
            <h3 className="text-lg font-semibold">No saved results yet</h3>
            <p className="mt-2 text-sm text-ink-muted">Each finished run will appear here. Open a copy to try a different approach.</p>
            <button type="button" className="btn btn-ghost mt-5" onClick={onClose}>Back to workspace</button>
          </div>
        ) : next && (
          <button type="button" className="btn btn-ghost mt-4 w-full" onClick={() => setPage({ before: next })}>Load older results</button>
        ))}
        {loading && <p role="status" className="p-6 text-center text-sm text-ink-muted">Loading saved results…</p>}
        {error && !result && <LoadError message={error} onRetry={() => setPage({ ...page })} />}
        {selected && result && (
          <>
            <p className="text-sm text-ink-muted">{fullDate(selected.created_at)}</p>
            <h3 className="mt-2 whitespace-pre-wrap break-words text-lg font-semibold">{result.prompt || "Saved result"}</h3>
            <div className="mb-3 mt-6 flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-semibold">{files.length} saved {files.length === 1 ? "file" : "files"}</h4>
              {current && <span className="text-sm text-ink-muted">Compared with current result</span>}
            </div>
            <div className="space-y-2">
              {rows.map(({ file, latest, path, status }) => (
                <details key={path} className="rounded-xl border border-line open:bg-surface-raised">
                  <summary className="cursor-pointer px-3 py-3 text-sm">
                    <span className="inline-flex w-[90%] items-center gap-2 align-middle">
                      <FileText size={15} aria-hidden className="shrink-0 text-ink-muted" />
                      <span className="min-w-0 flex-1 break-all font-mono text-[13px]">{path}</span>
                      <span className={status === "Changed" ? "font-semibold text-accent-fg" : "text-ink-muted"}>{status}</span>
                    </span>
                  </summary>
                  {file && <Source label="Saved" file={file} />}
                  {latest && status !== "Unchanged" && <Source label="Current" file={latest} />}
                </details>
              ))}
              {!files.length && <pre className="whitespace-pre-wrap break-words text-sm">{result.artifact}</pre>}
            </div>
          </>
        )}
      </div>
      {result && (
        <div className="shrink-0 border-t border-line p-4">
          {error && <p className="mb-2 text-sm text-status-error-fg" role="alert">{error}</p>}
          <p className="mb-3 text-sm text-ink-muted">Open a copy in a new workspace. The original stays unchanged.</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="btn btn-ghost" disabled={busy || !files.length} onClick={() => onExport(files)}>
              <Download size={16} aria-hidden /> Export
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void openCopy()}>
              <GitFork size={16} aria-hidden /> {busy ? "Copying…" : "Open a copy"} <ArrowUpRight size={15} aria-hidden />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Source({ label, file }: { label: string; file: ArtifactFile }) {
  return (
    <div className="border-t border-line px-3 pb-3">
      <div className="flex items-center justify-between text-xs font-semibold text-ink-muted">
        {label}<CopyButton label={`${label} ${file.path}`} text={file.content} />
      </div>
      <pre tabIndex={0} className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-sunken p-3 font-mono text-xs leading-relaxed">{file.content}</pre>
    </div>
  );
}
