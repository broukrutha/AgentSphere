"use client";

import { Copy, ExternalLink, Loader2, Plus, RefreshCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import PageNav from "@/components/PageNav";
import NewWorkspaceModal from "@/components/NewWorkspaceModal";
import { useReveal, useStaggerIn } from "@/hooks/useMotion";
import { makeWorkspaceId, saveWorkspaceName } from "@/lib/workspaceApi";

type Workspace = {
  thread_id: string;
  name?: string | null;
  created_at: string | null;
  tokens: number;
  completed: boolean;
};

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

function formatDate(value: string | null) {
  if (!value) return "—";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function formatTokens(value: number) {
  return new Intl.NumberFormat().format(Number(value) || 0);
}

export default function WorkspacesDashboard() {
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [nameModalOpen, setNameModalOpen] = useState(false);
  const pageRef = useRef<HTMLElement>(null);
  useReveal(pageRef);
  useStaggerIn(pageRef, "tbody tr[data-stagger]", [workspaces]);

  const createNamed = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name);
    router.push(`/workspace/${encodeURIComponent(id)}`);
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`${API}/workspaces`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Unable to load workspaces (${response.status})`);
      const data = await response.json();
      setWorkspaces(data.workspaces ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load workspaces.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const duplicate = async (id: string) => {
    setBusy(id);
    try {
      const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/duplicate`, { method: "POST" });
      if (!response.ok) throw new Error("Unable to duplicate workspace.");
      const data = await response.json();
      router.push(`/workspace/${encodeURIComponent(data.workspace_id)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to duplicate workspace.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Delete this workspace and its saved checkpoints?")) return;
    setBusy(id);
    try {
      const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(detail || `Unable to delete workspace (HTTP ${response.status}).`);
      }
      setWorkspaces((items) => items.filter((item) => item.thread_id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to delete workspace.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <header data-reveal="up" className="mb-8 flex items-start justify-between gap-4">
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent">AgentSphere</p>
            <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Workspaces</h1>
            <p className="mt-2 text-sm text-gray-500">Load, duplicate, and manage your saved project sessions.</p>
          </div>
          <button className="btn-primary" onClick={() => setNameModalOpen(true)}>
            <Plus size={16} /> New workspace
          </button>
        </header>

        <section data-reveal="up" className="glass-panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <span className="text-sm font-medium text-gray-800">
              {workspaces.length} saved workspace{workspaces.length === 1 ? "" : "s"}
            </span>
            <button
              aria-label="Refresh workspaces"
              title="Refresh"
              onClick={() => void load()}
              className="rounded-md p-2 text-gray-500 hover:bg-white/60 hover:text-gray-800"
            >
              <RefreshCcw size={15} />
            </button>
          </div>

          {error && (
            <div className="border-b border-status-error/20 bg-status-error/5 px-5 py-3 text-sm text-status-error">
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 p-12 text-sm text-gray-500">
              <Loader2 className="animate-spin" size={16} /> Loading workspaces…
            </div>
          ) : workspaces.length === 0 ? (
            <div className="p-12 text-center text-sm text-gray-500">
              No saved workspaces yet. Start a new one to see it here.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-white/40 text-xs uppercase tracking-wide text-gray-500">
                  <tr>
                    <th className="px-5 py-3 font-medium">Workspace</th>
                    <th className="px-5 py-3 font-medium">Created</th>
                    <th className="px-5 py-3 font-medium">Tokens</th>
                    <th className="px-5 py-3 font-medium">Status</th>
                    <th className="px-5 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {workspaces.map((workspace) => (
                    <tr
                      key={workspace.thread_id}
                      data-stagger
                      className="cursor-pointer hover:bg-white/50"
                      onClick={() => router.push(`/workspace/${encodeURIComponent(workspace.thread_id)}`)}
                    >
                      <td className="max-w-[260px] px-5 py-4" title={workspace.thread_id}>
                        <div className="truncate text-sm font-medium text-gray-900">
                          {workspace.name || "Untitled Workspace"}
                        </div>
                        <div className="truncate font-mono text-[11px] text-gray-500">
                          {workspace.thread_id}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-5 py-4 text-gray-600">
                        {formatDate(workspace.created_at)}
                      </td>
                      <td className="px-5 py-4 font-mono text-gray-700">
                        {formatTokens(workspace.tokens)}
                      </td>
                      <td className="px-5 py-4">
                        <span
                          className={`status-pill ${workspace.completed ? "status-pill--success" : "status-pill--idle"
                            }`}
                        >
                          {workspace.completed ? "Completed" : "In progress"}
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                          <button
                            title="Load workspace"
                            onClick={() =>
                              router.push(`/workspace/${encodeURIComponent(workspace.thread_id)}`)
                            }
                            className="rounded-md p-2 text-gray-500 hover:bg-accent-soft/25 hover:text-accent"
                          >
                            <ExternalLink size={15} />
                          </button>
                          <button
                            title="Duplicate workspace"
                            disabled={busy === workspace.thread_id}
                            onClick={() => void duplicate(workspace.thread_id)}
                            className="rounded-md p-2 text-gray-500 hover:bg-accent-soft/25 hover:text-accent disabled:opacity-40"
                          >
                            <Copy size={15} />
                          </button>
                          <button
                            title="Delete workspace"
                            disabled={busy === workspace.thread_id}
                            onClick={() => void remove(workspace.thread_id)}
                            className="rounded-md p-2 text-gray-500 hover:bg-status-error/10 hover:text-status-error disabled:opacity-40"
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
      <NewWorkspaceModal
        open={nameModalOpen}
        defaultName={`Workspace ${workspaces.length + 1}`}
        onClose={() => setNameModalOpen(false)}
        onConfirm={createNamed}
      />
    </main>
  );
}