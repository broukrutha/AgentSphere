"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import AgentIcon from "@/components/AgentIcon";
import LoadError from "@/components/LoadError";
import StagePage from "@/components/stage/StagePage";
import { useStaggerIn } from "@/hooks/useMotion";
import { agentLabel } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { formatDuration } from "@/lib/liveRun";
import { fullDate, timeAgo } from "@/lib/time";
import { UNTITLED } from "@/lib/workspaceApi";

const PAGE_SIZE = 25;

interface Log {
  id: number;
  occurred_at: string;
  agent_name: string;
  agent_type: string;
  workspace_id?: string;
  workspace_name?: string | null;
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

function When({ at }: { at: string }) {
  return (
    <time dateTime={at} title={fullDate(at)}>
      {timeAgo(at)}
    </time>
  );
}

function WorkspaceLink({ log }: { log: Log }) {
  const id = log.workspace_id || log.thread_id;
  if (!id) return <span className="text-ink-muted">No workspace</span>;
  return (
    <Link
      href={`/workspace/${encodeURIComponent(id)}`}
      title={id}
      className="block truncate rounded text-ink-soft underline-offset-4 hover:text-accent-fg hover:underline"
    >
      {log.workspace_name || UNTITLED}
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

  // The page of logs as columns, oldest first, by the time each one took.
  const bars = useMemo(() => {
    const most = Math.max(1, ...logs.map((log) => log.latency_ms));
    return [...logs].reverse().map((log) => ({ height: Math.round(Math.max(0.04, Math.sqrt(log.latency_ms / most)) * 100) / 100, hot: !log.success }));
  }, [logs]);

  return (
    <StagePage
      word="Logs"
      scene={bars.length > 0 ? { name: "page", show: "bars", bars } : { name: "page", show: "dust" }}
      intro={
        total === null
          ? "Every time an agent runs, with its time, tokens and errors."
          : `${total.toLocaleString()} agent ${total === 1 ? "execution" : "executions"}${query ? ` matching “${query}”` : ""}.${bars.length > 0 ? " Each column is how long one took, newest on the right. Coral ones failed." : ""}`
      }
    >
      <label className="search mt-8">
        <Search size={19} className="shrink-0" aria-hidden />
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search logs" placeholder="Agent, workspace or error" />
      </label>

      <section ref={sectionRef} aria-label="Agent executions" className="mt-3">
        <span role="status" className="sr-only">
          {loading ? "Loading logs…" : ""}
        </span>
        {error ? (
          <LoadError message={error} onRetry={() => setAttempt((n) => n + 1)} />
        ) : !first && logs.length === 0 ? (
          <div className="border-t border-line-strong py-12">
            <p className="headline">{query ? `Nothing matches “${query}”` : "Nothing logged yet"}</p>
            <p className="mt-2 text-[17px] text-ink-soft">{query ? "Try an agent's name or part of an error." : "Agents show up here once they run."}</p>
          </div>
        ) : (
          <div aria-busy={loading} className={`transition-opacity duration-200 ${loading && !first ? "opacity-50" : ""}`}>
            {/* Wide screens: a table with fixed columns, so nothing re-flows when rows arrive. */}
            <table className="hidden w-full table-fixed text-left text-[15px] lg:table">
              <colgroup>
                <col className="w-[156px]" />
                <col className="w-[190px]" />
                <col />
                <col className="w-[104px]" />
                <col className="w-[88px]" />
                <col className="w-[92px]" />
              </colgroup>
              <thead className="border-b border-line-strong">
                <tr className="text-[14px] text-ink-muted [&>th]:h-11 [&>th]:px-3 [&>th]:font-semibold">
                  <th scope="col">When</th>
                  <th scope="col">Agent</th>
                  <th scope="col">Workspace</th>
                  <th scope="col">Result</th>
                  <th scope="col" className="text-right">Time</th>
                  <th scope="col" className="text-right">Tokens</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line border-b border-line">
                {first
                  ? // A full page of placeholders: the table is already the size its data needs.
                    Array.from({ length: PAGE_SIZE }, (_, i) => (
                      <tr key={i} aria-hidden>
                        {[96, 110, 210, 64, 40, 36].map((w, col) => (
                          <td key={col} className="h-[57px] px-3">
                            <div className="skeleton h-3 max-w-full" style={{ width: w }} />
                          </td>
                        ))}
                      </tr>
                    ))
                  : logs.map((log) => (
                      <tr key={log.id} data-stagger className="transition-colors hover:bg-accent-soft [&>td]:h-[57px] [&>td]:px-3 [&>td]:py-2">
                        <td className="whitespace-nowrap text-[14px] tabular-nums text-ink-muted">
                          <When at={log.occurred_at} />
                        </td>
                        <td>
                          <div className="flex items-center gap-2 font-bold text-ink">
                            <AgentIcon id={log.agent_name} size={18} className="shrink-0 text-ink-muted" />
                            <span className="truncate">{agentLabel(log.agent_name)}</span>
                          </div>
                        </td>
                        <td>
                          <WorkspaceLink log={log} />
                          {log.error && (
                            <p className="line-clamp-2 break-words text-[14px] text-status-error-fg" title={log.error}>
                              {log.error}
                            </p>
                          )}
                        </td>
                        <td>
                          <Result log={log} />
                        </td>
                        <td className="text-right text-[14px] tabular-nums text-ink-soft">{formatDuration(log.latency_ms)}</td>
                        <td className="text-right text-[14px] tabular-nums text-ink-soft">{log.tokens.toLocaleString()}</td>
                      </tr>
                    ))}
              </tbody>
            </table>

            {/* Narrow screens: the same facts as cards. */}
            <ul className="divide-y divide-line border-b border-line lg:hidden">
              {first
                ? Array.from({ length: 8 }, (_, i) => (
                    <li key={i} aria-hidden className="space-y-2.5 py-4">
                      <div className="skeleton h-3 w-32" />
                      <div className="skeleton h-2.5 w-56 max-w-full" />
                    </li>
                  ))
                : logs.map((log) => (
                    <li key={log.id} data-stagger className="space-y-1.5 py-4">
                      <div className="flex items-center gap-2">
                        <AgentIcon id={log.agent_name} size={18} className="shrink-0 text-ink-muted" />
                        <span className="min-w-0 flex-1 truncate text-[17px] font-bold text-ink">{agentLabel(log.agent_name)}</span>
                        <Result log={log} />
                      </div>
                      <WorkspaceLink log={log} />
                      <p className="flex flex-wrap gap-x-3 text-[14px] tabular-nums text-ink-muted">
                        <When at={log.occurred_at} />
                        <span>{formatDuration(log.latency_ms)}</span>
                        <span>{log.tokens.toLocaleString()} tokens</span>
                      </p>
                      {log.error && <p className="line-clamp-3 break-words text-[14px] text-status-error-fg">{log.error}</p>}
                    </li>
                  ))}
            </ul>
          </div>
        )}
        {!error && pages > 1 && (
          <div className="flex items-center justify-between py-4 text-[15px] text-ink-muted">
            <span className="tabular-nums">
              Page {page} of {pages}
            </span>
            <div className="flex gap-2">
              <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page" className="disc">
                <ChevronLeft size={20} aria-hidden />
              </button>
              <button type="button" disabled={page >= pages} onClick={() => setPage((p) => p + 1)} aria-label="Next page" className="disc">
                <ChevronRight size={20} aria-hidden />
              </button>
            </div>
          </div>
        )}
      </section>
    </StagePage>
  );
}
