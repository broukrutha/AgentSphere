"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight, ScrollText, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import AgentIcon from "@/components/AgentIcon";
import LoadError from "@/components/LoadError";
import PageHeader from "@/components/PageHeader";
import PageNav from "@/components/PageNav";
import { useStaggerIn } from "@/hooks/useMotion";
import { agentLabel } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { formatDuration } from "@/lib/liveRun";

const PAGE_SIZE = 25;

interface Log {
  id: number;
  occurred_at: string;
  agent_name: string;
  agent_type: string;
  workspace_id?: string;
  thread_id?: string;
  success: boolean;
  latency_ms: number;
  tokens: number;
  error?: string;
  model?: string;
}

function Result({ log }: { log: Log }) {
  return log.success ? (
    <span className="status-pill status-pill--success">Success</span>
  ) : (
    <span className="status-pill status-pill--error">Failed</span>
  );
}

function WorkspaceLink({ id }: { id?: string }) {
  if (!id) return <span className="text-ink-muted">No workspace</span>;
  return (
    <Link
      href={`/workspace/${encodeURIComponent(id)}`}
      title={id}
      className="block truncate rounded font-mono text-xs text-ink-soft underline-offset-2 hover:text-accent-fg hover:underline"
    >
      {id}
    </Link>
  );
}

export default function LogsPage() {
  const [logs, setLogs] = useState<Log[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const sectionRef = useRef<HTMLElement>(null);
  useStaggerIn(sectionRef, "[data-stagger]", [logs]);

  // Search as you type, once typing pauses.
  useEffect(() => {
    if (search === query) return;
    const timer = setTimeout(() => {
      setPage(1);
      setQuery(search);
    }, 300);
    return () => clearTimeout(timer);
  }, [search, query]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetchJson<{ items?: Log[]; pages?: number; total?: number }>(
      `/logs?page=${page}&page_size=${PAGE_SIZE}&search=${encodeURIComponent(query)}`,
      "Unable to load logs",
      { signal: controller.signal }
    )
      .then((data) => {
        setLogs(data.items ?? []);
        setPages(Math.max(1, data.pages ?? 1));
        setTotal(data.total ?? 0);
        setError("");
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(reasonOf(err));
        setLoading(false);
      });
    return () => controller.abort();
  }, [page, query, attempt]);

  const first = loading && total === null;

  return (
    <main className="app-canvas p-3 sm:p-5 md:p-8">
      <div className="mx-auto max-w-7xl">
        <PageNav />

        <PageHeader
          title="Logs"
          description={
            total === null
              ? "Every time an agent runs, with its time, tokens and errors."
              : `${total.toLocaleString()} agent ${total === 1 ? "execution" : "executions"}${query ? ` matching “${query}”` : ""}.`
          }
        >
          <label className="flex h-10 w-full max-w-sm items-center gap-2 rounded-[10px] border border-line-strong bg-surface px-3 text-ink-muted focus-within:border-accent focus-within:ring-[3px] focus-within:ring-accent/20">
            <Search size={15} className="shrink-0" aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Search logs"
              placeholder="Agent, workspace or error"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-muted focus-visible:outline-none"
            />
          </label>
        </PageHeader>

        <section ref={sectionRef} data-reveal="up" aria-label="Agent executions" className="panel overflow-hidden">
          <span role="status" className="sr-only">
            {loading ? "Loading logs…" : ""}
          </span>
          {error ? (
            <LoadError message={error} onRetry={() => setAttempt((n) => n + 1)} />
          ) : !first && logs.length === 0 ? (
            <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-accent-soft text-accent-fg">
                <ScrollText size={18} aria-hidden />
              </div>
              <p className="text-[13px] text-ink-soft">
                {query ? `Nothing matches “${query}”.` : "Nothing logged yet. Agents show up here once they run."}
              </p>
            </div>
          ) : (
            <div aria-busy={loading} className={`transition-opacity duration-200 ${loading && !first ? "opacity-50" : ""}`}>
              {/* Wide screens: a table with fixed columns, so nothing re-flows when rows arrive. */}
              <table className="hidden w-full table-fixed text-left text-[13px] lg:table">
                <colgroup>
                  <col className="w-[178px]" />
                  <col className="w-[200px]" />
                  <col />
                  <col className="w-[104px]" />
                  <col className="w-[88px]" />
                  <col className="w-[84px]" />
                  <col className="w-[28%]" />
                </colgroup>
                <thead className="border-b border-line bg-surface-raised">
                  <tr className="eyebrow [&>th]:h-10 [&>th]:px-4">
                    <th scope="col">When</th>
                    <th scope="col">Agent</th>
                    <th scope="col">Workspace</th>
                    <th scope="col">Result</th>
                    <th scope="col" className="text-right">Time</th>
                    <th scope="col" className="text-right">Tokens</th>
                    <th scope="col">Error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {first
                    ? // A full page of placeholders: the table is already the size its data needs.
                      Array.from({ length: PAGE_SIZE }, (_, i) => (
                        <tr key={i} aria-hidden>
                          {[120, 110, 210, 64, 40, 36, 90].map((w, col) => (
                            <td key={col} className="h-[53px] px-4">
                              <div className="skeleton h-3 max-w-full" style={{ width: w }} />
                            </td>
                          ))}
                        </tr>
                      ))
                    : logs.map((log) => (
                        <tr key={log.id} data-stagger className="transition-colors hover:bg-surface-raised [&>td]:h-[53px] [&>td]:px-4 [&>td]:py-2">
                          <td className="whitespace-nowrap font-mono text-xs text-ink-muted">{new Date(log.occurred_at).toLocaleString()}</td>
                          <td>
                            <div className="flex items-center gap-2 font-medium text-ink">
                              <AgentIcon id={log.agent_name} size={15} className="shrink-0 text-ink-muted" />
                              <span className="truncate">{agentLabel(log.agent_name)}</span>
                            </div>
                          </td>
                          <td>
                            <WorkspaceLink id={log.workspace_id || log.thread_id} />
                          </td>
                          <td>
                            <Result log={log} />
                          </td>
                          <td className="text-right font-mono text-xs tabular-nums text-ink-soft">{formatDuration(log.latency_ms)}</td>
                          <td className="text-right font-mono text-xs tabular-nums text-ink-soft">{log.tokens.toLocaleString()}</td>
                          <td className="text-xs text-status-error-fg" title={log.error}>
                            <span className="line-clamp-2 break-words">{log.error}</span>
                          </td>
                        </tr>
                      ))}
                </tbody>
              </table>

              {/* Narrow screens: the same facts as cards. */}
              <ul className="divide-y divide-line lg:hidden">
                {first
                  ? Array.from({ length: 8 }, (_, i) => (
                      <li key={i} aria-hidden className="space-y-2.5 px-4 py-4">
                        <div className="skeleton h-3 w-32" />
                        <div className="skeleton h-2.5 w-56 max-w-full" />
                      </li>
                    ))
                  : logs.map((log) => (
                      <li key={log.id} data-stagger className="space-y-1.5 px-4 py-3.5">
                        <div className="flex items-center gap-2">
                          <AgentIcon id={log.agent_name} size={15} className="shrink-0 text-ink-muted" />
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{agentLabel(log.agent_name)}</span>
                          <Result log={log} />
                        </div>
                        <WorkspaceLink id={log.workspace_id || log.thread_id} />
                        <p className="flex flex-wrap gap-x-3 font-mono text-meta tabular-nums text-ink-muted">
                          <span>{new Date(log.occurred_at).toLocaleString()}</span>
                          <span>{formatDuration(log.latency_ms)}</span>
                          <span>{log.tokens.toLocaleString()} tokens</span>
                        </p>
                        {log.error && <p className="line-clamp-3 break-words text-xs text-status-error-fg">{log.error}</p>}
                      </li>
                    ))}
              </ul>
            </div>
          )}
          {!error && pages > 1 && (
            <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-ink-muted">
              <span className="tabular-nums">
                Page {page} of {pages}
              </span>
              <div className="flex gap-1.5">
                <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page" className="btn btn-sm btn-ghost">
                  <ChevronLeft size={15} aria-hidden />
                </button>
                <button type="button" disabled={page >= pages} onClick={() => setPage((p) => p + 1)} aria-label="Next page" className="btn btn-sm btn-ghost">
                  <ChevronRight size={15} aria-hidden />
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
