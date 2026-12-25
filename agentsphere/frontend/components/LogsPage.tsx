"use client";

import Link from "next/link";
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCcw, Search, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useStaggerIn } from "@/hooks/useMotion";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const PAGE_SIZE = 25;
const MAX_SEARCH_LENGTH = 200;

type Log = {
  id: number;
  occurred_at: string;
  agent_name: string;
  agent_type: string;
  workspace_id?: string | null;
  thread_id?: string | null;
  success: boolean;
  latency_ms?: number | null;
  tokens?: number | null;
  error?: string | null;
  model?: string | null;
};

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString();
}

export default function LogsPage() {
  const [logs, setLogs] = useState<Log[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [refreshTick, setRefreshTick] = useState(0);
  const pageRef = useRef<HTMLElement>(null);
  useStaggerIn(pageRef, "tbody tr[data-stagger]", [logs]);

  // Read initial ?search= safely on the client without useSearchParams() so static
  // prerendering succeeds without needing a Suspense boundary in app/logs/page.tsx.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const initialSearch = (params.get("search") ?? "").slice(0, MAX_SEARCH_LENGTH);
    if (initialSearch) {
      setSearch(initialSearch);
      setQuery(initialSearch);
    }
    setInitialized(true);
  }, []);

  useEffect(() => {
    if (!initialized) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    fetch(
      `${API}/logs?page=${page}&page_size=${PAGE_SIZE}&search=${encodeURIComponent(query)}`,
      { cache: "no-store", signal: controller.signal }
    )
      .then((response) => {
        if (!response.ok) throw new Error(`Unable to load logs (HTTP ${response.status}).`);
        return response.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        const items: Log[] = Array.isArray(data.items) ? data.items : [];
        const nextTotal = typeof data.total === "number" ? data.total : items.length;
        const nextPages = typeof data.pages === "number" ? data.pages : nextTotal === 0 ? 0 : 1;
        setLogs(items);
        setPages(nextPages);
        setTotal(nextTotal);
        setExpandedIds(new Set());
        setError("");
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setLogs([]);
        setPages(0);
        setTotal(0);
        setExpandedIds(new Set());
        setError(err instanceof Error ? err.message : "Unable to load logs.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [initialized, page, query, refreshTick]);

  const submitSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = search.slice(0, MAX_SEARCH_LENGTH);
    setPage(1);
    setQuery(next);
    if (next === query && page === 1) {
      setRefreshTick((t) => t + 1);
    }
  };

  const clearSearch = () => {
    setSearch("");
    setPage(1);
    setQuery("");
  };

  const refresh = () => {
    setRefreshTick((t) => t + 1);
  };

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const paginationLabel =
    pages === 0 ? "Page 0 of 0" : `Page ${page} of ${pages}`;

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-7xl">
        <PageNav />

        <div data-reveal="up" className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent-dim">
              System telemetry
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Global logs</h1>
            <p className="mt-2 text-sm text-gray-600 tabular-nums">
              {loading && logs.length === 0
                ? "Loading telemetry…"
                : error
                ? "Telemetry unavailable"
                : `${total.toLocaleString()} agent execution${total === 1 ? "" : "s"}`}
            </p>
            <span role="status" className="sr-only">
              {loading ? "Loading telemetry…" : ""}
            </span>
          </div>
          <div className="flex w-full max-w-xl flex-wrap items-center justify-end gap-2 sm:flex-nowrap">
            <form
              role="search"
              onSubmit={submitSearch}
              className="glass-floating flex min-w-0 flex-1 items-center gap-2 px-3 py-2"
            >
              <Search size={15} className="shrink-0 text-gray-600" aria-hidden="true" />
              <input
                type="search"
                value={search}
                maxLength={MAX_SEARCH_LENGTH}
                aria-label="Search logs"
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search agents, workspaces, errors…"
                className="min-w-0 flex-1 bg-transparent text-sm text-gray-800 outline-none placeholder:text-gray-600"
              />
              {(search || query) && (
                <button
                  type="button"
                  onClick={clearSearch}
                  aria-label="Clear search"
                  className="shrink-0 rounded p-0.5 text-gray-600 hover:bg-white/60 hover:text-gray-900"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
              <button type="submit" className="btn-primary shrink-0 !px-3 !py-1 !text-xs">
                Search
              </button>
            </form>
            <button
              type="button"
              onClick={refresh}
              disabled={loading}
              aria-label="Refresh logs"
              title="Refresh logs"
              className="btn-ghost shrink-0 !px-3 !py-2 disabled:opacity-50"
            >
              <RefreshCcw size={15} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div data-reveal="up" className="glass-panel">
          {error && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 border-b border-red-200 bg-red-50/80 px-5 py-3 text-sm text-red-700"
            >
              <span className="min-w-0 break-words">{error}</span>
              <button
                type="button"
                onClick={refresh}
                className="shrink-0 rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
              >
                Retry
              </button>
            </div>
          )}
          <div
            className="overflow-x-auto"
            role="region"
            aria-label="Agent telemetry table"
            tabIndex={0}
          >
            {/* Fixed column widths: columns no longer re-flow when rows arrive. */}
            <table className="w-full min-w-[1080px] table-fixed text-left text-sm">
              <colgroup>
                <col className="w-[44px]" />
                <col className="w-[185px]" />
                <col className="w-[180px]" />
                <col className="w-[240px]" />
                <col className="w-[105px]" />
                <col className="w-[100px]" />
                <col className="w-[90px]" />
                <col />
              </colgroup>
              <thead className="border-b border-border bg-white/40 text-xs uppercase tracking-wide text-gray-600">
                <tr>
                  <th scope="col" className="px-2 py-3 text-center font-medium">
                    <span className="sr-only">Details</span>
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">Time</th>
                  <th scope="col" className="px-4 py-3 font-medium">Agent / Model</th>
                  <th scope="col" className="px-4 py-3 font-medium">Workspace / thread</th>
                  <th scope="col" className="px-4 py-3 font-medium">Result</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium tabular-nums">
                    Latency
                  </th>
                  <th scope="col" className="px-4 py-3 text-right font-medium tabular-nums">
                    Tokens
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">Error</th>
                </tr>
              </thead>
              <tbody
                aria-busy={loading}
                className={`divide-y divide-border transition-opacity duration-200 ${
                  loading && logs.length > 0 ? "opacity-50" : ""
                }`}
              >
                {loading && logs.length === 0 && !error ? (
                  Array.from({ length: 10 }, (_, i) => (
                    <tr key={`skeleton-${i}`} aria-hidden="true">
                      <td className="px-2 py-3" />
                      {[26, 22, 32, 14, 10, 8, 16].map((w, col) => (
                        <td key={col} className="px-4 py-3">
                          <div
                            className="h-3 animate-pulse rounded bg-gray-300/40"
                            style={{ width: `${w * 4}px`, maxWidth: "100%" }}
                          />
                          <div className="mt-2 h-2.5 w-1/2 animate-pulse rounded bg-gray-300/25" />
                        </td>
                      ))}
                    </tr>
                  ))
                ) : !error && logs.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="p-8 text-center text-gray-600">
                      No matching logs.
                    </td>
                  </tr>
                ) : (
                  logs.map((log) => {
                    const isExpanded = expandedIds.has(log.id);
                    const detailId = `log-detail-${log.id}`;
                    const latencyLabel =
                      log.latency_ms === null ||
                      log.latency_ms === undefined ||
                      !Number.isFinite(Number(log.latency_ms))
                        ? "—"
                        : `${Number(log.latency_ms).toLocaleString()} ms`;

                    return (
                      <Fragment key={log.id}>
                        <tr data-stagger className="hover:bg-white/50">
                          <td className="px-2 py-3 text-center">
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-controls={detailId}
                              aria-label={
                                isExpanded
                                  ? `Collapse details for ${log.agent_name} log ${log.id}`
                                  : `Expand details for ${log.agent_name} log ${log.id}`
                              }
                              onClick={() => toggleExpand(log.id)}
                              className="rounded p-1 text-gray-600 hover:bg-white/70 hover:text-gray-900"
                            >
                              {isExpanded ? (
                                <ChevronDown size={14} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={14} aria-hidden="true" />
                              )}
                            </button>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-gray-600">
                            {formatTimestamp(log.occurred_at)}
                          </td>
                          <td className="px-4 py-3">
                            <div className="truncate font-medium capitalize text-gray-900">
                              {log.agent_name.replaceAll("_", " ")}
                            </div>
                            <div className="truncate text-xs capitalize text-gray-600">
                              {log.agent_type}
                            </div>
                            {log.model && (
                              <div
                                className="truncate font-mono text-[11px] text-gray-600"
                                title={log.model}
                              >
                                {log.model}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 font-mono text-xs text-gray-700">
                            {log.workspace_id ? (
                              <Link
                                href={`/workspace/${encodeURIComponent(log.workspace_id)}`}
                                className="block truncate rounded text-violet-700 hover:underline"
                                title={log.workspace_id}
                              >
                                {log.workspace_id}
                              </Link>
                            ) : (
                              <div className="truncate">—</div>
                            )}
                            <div
                              className="truncate text-gray-600"
                              title={log.thread_id || undefined}
                            >
                              {log.thread_id || "—"}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {log.success ? (
                              <span className="status-pill status-pill--success">Success</span>
                            ) : (
                              <span className="status-pill status-pill--error">Failed</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-gray-700">
                            {latencyLabel}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-gray-700">
                            {formatNumber(log.tokens)}
                          </td>
                          <td className="px-4 py-3 text-xs text-red-700">
                            {log.error ? (
                              <button
                                type="button"
                                aria-expanded={isExpanded}
                                aria-controls={detailId}
                                onClick={() => toggleExpand(log.id)}
                                className="block w-full truncate rounded text-left hover:underline"
                                title={log.error}
                              >
                                {log.error}
                              </button>
                            ) : (
                              <span className="text-gray-600">—</span>
                            )}
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr id={detailId} className="bg-white/55">
                            <td colSpan={8} className="px-5 py-4 text-xs text-gray-700">
                              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                <div>
                                  <dt className="font-semibold uppercase tracking-wide text-gray-600">
                                    Model
                                  </dt>
                                  <dd className="mt-0.5 break-all font-mono text-gray-900">
                                    {log.model || "—"}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="font-semibold uppercase tracking-wide text-gray-600">
                                    Workspace
                                  </dt>
                                  <dd className="mt-0.5 break-all font-mono text-gray-900">
                                    {log.workspace_id ? (
                                      <Link
                                        href={`/workspace/${encodeURIComponent(log.workspace_id)}`}
                                        className="text-violet-700 hover:underline"
                                      >
                                        {log.workspace_id}
                                      </Link>
                                    ) : (
                                      "—"
                                    )}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="font-semibold uppercase tracking-wide text-gray-600">
                                    Thread
                                  </dt>
                                  <dd className="mt-0.5 break-all font-mono text-gray-900">
                                    {log.thread_id || "—"}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="font-semibold uppercase tracking-wide text-gray-600">
                                    Occurred at
                                  </dt>
                                  <dd className="mt-0.5 font-mono text-gray-900">
                                    {formatTimestamp(log.occurred_at)}
                                  </dd>
                                </div>
                              </dl>
                              {log.error && (
                                <div className="mt-3">
                                  <div className="font-semibold uppercase tracking-wide text-red-700">
                                    Error details
                                  </div>
                                  <pre className="mt-1 whitespace-pre-wrap break-words rounded-lg border border-red-200 bg-red-50/70 p-3 font-mono text-xs text-red-700">
                                    {log.error}
                                  </pre>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-gray-600">
            <span className="tabular-nums">{paginationLabel}</span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => p - 1)}
                aria-label="Previous page"
                className="btn-ghost !p-1.5 disabled:opacity-40"
              >
                <ChevronLeft size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={pages === 0 || page >= pages || loading}
                onClick={() => setPage((p) => p + 1)}
                aria-label="Next page"
                className="btn-ghost !p-1.5 disabled:opacity-40"
              >
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
