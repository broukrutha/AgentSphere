"use client";

import { Search, ChevronLeft, ChevronRight} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useReveal, useStaggerIn } from "@/hooks/useMotion";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
type Log = {
  id: number; occurred_at: string; agent_name: string; agent_type: string;
  workspace_id?: string; thread_id?: string; success: boolean;
  latency_ms: number; tokens: number; error?: string; model?: string;
};

export default function LogsPage() {
  const [logs, setLogs] = useState<Log[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const pageRef = useRef<HTMLElement>(null);
  useReveal(pageRef);
  useStaggerIn(pageRef, "tbody tr[data-stagger]", [logs]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`${API}/logs?page=${page}&page_size=25&search=${encodeURIComponent(query)}`)
      .then((response) => {
        if (!response.ok) throw new Error(`Unable to load logs (${response.status})`);
        return response.json();
      })
      .then((data) => {
        if (!cancelled) { setLogs(data.items ?? []); setPages(data.pages ?? 1); setTotal(data.total ?? 0); setError(""); }
      })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : "Unable to load logs"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [page, query]);

  const submitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    setPage(1);
    setQuery(search);
  };

    return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-7xl">
        <PageNav />

        <div data-reveal="up" className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent">
              System telemetry
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Global logs</h1>
            <p className="mt-2 text-sm text-gray-500">{total.toLocaleString()} agent executions</p>
          </div>
          <form
            onSubmit={submitSearch}
            className="glass-floating flex w-full max-w-md items-center gap-2 px-3 py-2"
          >
            <Search size={15} className="text-gray-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search agents, workspaces, errors…"
              className="min-w-0 flex-1 bg-transparent text-sm text-gray-800 outline-none placeholder:text-gray-400"
            />
            <button className="btn-primary !px-3 !py-1 !text-xs">Search</button>
          </form>
        </div>

        <div data-reveal="up" className="glass-panel">
          {error && (
            <div className="border-b border-status-error/20 bg-status-error/5 px-5 py-3 text-sm text-status-error">
              {error}
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead className="border-b border-border bg-white/40 text-xs uppercase tracking-wide text-gray-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Time</th>
                  <th className="px-4 py-3 font-medium">Agent</th>
                  <th className="px-4 py-3 font-medium">Workspace / thread</th>
                  <th className="px-4 py-3 font-medium">Result</th>
                  <th className="px-4 py-3 text-right font-medium">Latency</th>
                  <th className="px-4 py-3 text-right font-medium">Tokens</th>
                  <th className="px-4 py-3 font-medium">Error</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-gray-500">Loading telemetry…</td>
                  </tr>
                ) : logs.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-gray-500">No matching logs.</td>
                  </tr>
                ) : (
                  logs.map((log) => (
                    <tr key={log.id} data-stagger className="hover:bg-white/50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-gray-500">
                        {new Date(log.occurred_at).toLocaleString()}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium capitalize text-gray-900">
                          {log.agent_name.replaceAll("_", " ")}
                        </div>
                        <div className="text-xs capitalize text-gray-500">{log.agent_type}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-gray-700">
                        <div>{log.workspace_id || "—"}</div>
                        <div className="text-gray-500">{log.thread_id || "—"}</div>
                      </td>
                      <td className="px-4 py-3">
                        {log.success ? (
                          <span className="status-pill status-pill--success">Success</span>
                        ) : (
                          <span className="status-pill status-pill--error">Failed</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-gray-700">
                        {log.latency_ms} ms
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-gray-700">
                        {log.tokens.toLocaleString()}
                      </td>
                      <td
                        className="max-w-xs truncate px-4 py-3 text-xs text-status-error"
                        title={log.error}
                      >
                        {log.error || "—"}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-gray-500">
            <span>Page {page} of {pages}</span>
            <div className="flex gap-2">
              <button
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className="btn-ghost !p-1.5 disabled:opacity-40"
              >
                <ChevronLeft size={15} />
              </button>
              <button
                disabled={page >= pages}
                onClick={() => setPage((p) => p + 1)}
                className="btn-ghost !p-1.5 disabled:opacity-40"
              >
                <ChevronRight size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
