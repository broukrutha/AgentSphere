"use client";

import Link from "next/link";
import { Copy, ExternalLink, Loader2, Plus, RefreshCcw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import PageNav from "@/components/PageNav";
import NewWorkspaceModal from "@/components/NewWorkspaceModal";
import { useStaggerIn } from "@/hooks/useMotion";
import { makeWorkspaceId, saveWorkspaceName } from "@/lib/workspaceApi";

type Workspace = {
  thread_id: string;
  name?: string | null;
  created_at: string | null;
  tokens: number;
  completed: boolean;
};

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

async function extractErrorText(response: Response, fallback: string): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    const detail = parsed?.detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (Array.isArray(detail)) {
      const messages = detail
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object") {
            const loc = Array.isArray(item.loc)
              ? item.loc.filter((part: unknown) => part !== "body").join(".")
              : "";
            const msg = typeof item.msg === "string" ? item.msg : JSON.stringify(item);
            return loc ? `${loc}: ${msg}` : msg;
          }
          return String(item);
        })
        .filter(Boolean);
      if (messages.length > 0) return messages.join("; ");
    }
    if (detail !== undefined) return JSON.stringify(detail);
  } catch {
    // Non-JSON response body
  }
  return raw.trim() || fallback;
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function formatTokens(value: number): string {
  const numeric = Number(value);
  return new Intl.NumberFormat().format(Number.isFinite(numeric) ? numeric : 0);
}

function workspaceLabel(workspace: Workspace): string {
  return workspace.name?.trim() || "Untitled Workspace";
}

function setMembership(prev: Set<string>, id: string, present: boolean): Set<string> {
  const next = new Set(prev);
  if (present) next.add(id);
  else next.delete(id);
  return next;
}

export default function WorkspacesDashboard() {
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());
  const [nameModalOpen, setNameModalOpen] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<Workspace | null>(null);
  const [confirmError, setConfirmError] = useState("");
  const pageRef = useRef<HTMLElement>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const confirmTitleId = useId();
  useStaggerIn(pageRef, "tbody tr[data-stagger]", [workspaces]);

  const createNamed = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name);
    router.push(`/workspace/${encodeURIComponent(id)}`);
  };

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`${API}/workspaces`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(
          await extractErrorText(response, `Unable to load workspaces (HTTP ${response.status}).`)
        );
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      setWorkspaces(Array.isArray(data.workspaces) ? data.workspaces : []);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      setError(err instanceof Error ? err.message : "Unable to load workspaces.");
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [load]);

  const closeConfirm = useCallback(() => {
    setConfirmTarget(null);
    setConfirmError("");
    const trigger = confirmTriggerRef.current;
    confirmTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, []);

  // Accessible dialog behavior for delete confirmation modal.
  const confirmBusy = confirmTarget ? deletingIds.has(confirmTarget.thread_id) : false;
  useEffect(() => {
    if (!confirmTarget) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      confirmCancelRef.current?.focus();
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!confirmBusy) {
          event.preventDefault();
          closeConfirm();
        }
        return;
      }
      if (event.key !== "Tab") return;
      const container = confirmDialogRef.current;
      if (!container) return;
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (!active || !container.contains(active) || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || !container.contains(active) || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [confirmTarget, confirmBusy, closeConfirm]);

  const duplicate = async (id: string) => {
    if (busyIds.has(id) || deletingIds.has(id)) return;
    setError("");
    setBusyIds((prev) => setMembership(prev, id, true));
    try {
      const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/duplicate`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(
          await extractErrorText(response, `Unable to duplicate workspace (HTTP ${response.status}).`)
        );
      }
      const data = await response.json();
      router.push(`/workspace/${encodeURIComponent(data.workspace_id)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to duplicate workspace.");
    } finally {
      setBusyIds((prev) => setMembership(prev, id, false));
    }
  };

  const requestRemove = (workspace: Workspace, trigger: HTMLElement | null) => {
    if (busyIds.has(workspace.thread_id) || deletingIds.has(workspace.thread_id)) return;
    confirmTriggerRef.current = trigger;
    setConfirmError("");
    setConfirmTarget(workspace);
  };

  const confirmRemove = async () => {
    if (!confirmTarget) return;
    const id = confirmTarget.thread_id;
    setConfirmError("");
    setError("");
    setBusyIds((prev) => setMembership(prev, id, true));
    setDeletingIds((prev) => setMembership(prev, id, true));
    try {
      const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        throw new Error(
          await extractErrorText(response, `Unable to delete workspace (HTTP ${response.status}).`)
        );
      }
      setWorkspaces((items) => items.filter((item) => item.thread_id !== id));
      closeConfirm();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to delete workspace.";
      setConfirmError(message);
      setError(message);
    } finally {
      setBusyIds((prev) => setMembership(prev, id, false));
      setDeletingIds((prev) => setMembership(prev, id, false));
    }
  };

  const countLabel = loading
    ? "Loading…"
    : error && workspaces.length === 0
    ? "Workspaces"
    : `${workspaces.length} saved workspace${workspaces.length === 1 ? "" : "s"}`;

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <header data-reveal="up" className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent-dim">
              AgentSphere
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Workspaces</h1>
            <p className="mt-2 text-sm text-gray-600">
              Load, duplicate, and manage your saved project sessions.
            </p>
          </div>
          <button
            type="button"
            className="btn-primary"
            onClick={() => setNameModalOpen(true)}
          >
            <Plus size={16} aria-hidden="true" /> New workspace
          </button>
        </header>

        <section data-reveal="up" className="glass-panel overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-4">
            <span className="text-sm font-medium text-gray-800">{countLabel}</span>
            <button
              type="button"
              aria-label="Refresh workspaces"
              title="Refresh"
              disabled={loading}
              onClick={() => void load()}
              className="rounded-md p-2 text-gray-600 hover:bg-white/60 hover:text-gray-900 disabled:opacity-40"
            >
              <RefreshCcw size={15} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 border-b border-red-200 bg-red-50/80 px-5 py-3 text-sm text-red-700"
            >
              <span className="min-w-0 break-words">{error}</span>
              <button
                type="button"
                onClick={() => void load()}
                className="shrink-0 rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
              >
                Retry
              </button>
            </div>
          )}

          {loading && workspaces.length === 0 ? (
            <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-gray-600">
              <Loader2 className="animate-spin" size={16} aria-hidden="true" /> Loading workspaces…
            </div>
          ) : !error && workspaces.length === 0 ? (
            <div className="p-12 text-center text-sm text-gray-600">
              No saved workspaces yet. Start a new one to see it here.
            </div>
          ) : workspaces.length === 0 ? null : (
            <div
              className="overflow-x-auto"
              role="region"
              aria-label="Workspaces table"
              tabIndex={0}
            >
              <table className="w-full text-left text-sm">
                <thead className="bg-white/40 text-xs uppercase tracking-wide text-gray-600">
                  <tr>
                    <th scope="col" className="px-5 py-3 font-medium">Workspace</th>
                    <th scope="col" className="px-5 py-3 font-medium">Created</th>
                    <th scope="col" className="px-5 py-3 font-medium">Tokens</th>
                    <th scope="col" className="px-5 py-3 font-medium">Status</th>
                    <th scope="col" className="px-5 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {workspaces.map((workspace) => {
                    const displayName = workspaceLabel(workspace);
                    const href = `/workspace/${encodeURIComponent(workspace.thread_id)}`;
                    const isBusy = busyIds.has(workspace.thread_id);
                    const isDeleting = deletingIds.has(workspace.thread_id);
                    const isDuplicating = isBusy && !isDeleting;

                    return (
                      <tr
                        key={workspace.thread_id}
                        data-stagger
                        aria-busy={isBusy}
                        className={isDeleting ? "opacity-50" : "hover:bg-white/50"}
                      >
                        <td className="max-w-[260px] px-5 py-4" title={workspace.thread_id}>
                          {isDeleting ? (
                            <span className="block truncate text-sm font-medium text-gray-700">
                              {displayName}
                            </span>
                          ) : (
                            <Link
                              href={href}
                              className="block truncate rounded text-sm font-medium text-gray-900 hover:text-violet-700 hover:underline"
                            >
                              {displayName}
                            </Link>
                          )}
                          <div className="truncate font-mono text-[11px] text-gray-600">
                            {workspace.thread_id}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-5 py-4 text-gray-600">
                          {formatDate(workspace.created_at)}
                        </td>
                        <td className="px-5 py-4 font-mono tabular-nums text-gray-700">
                          {formatTokens(workspace.tokens)}
                        </td>
                        <td className="px-5 py-4">
                          <span
                            className={`status-pill ${
                              workspace.completed ? "status-pill--success" : "status-pill--idle"
                            }`}
                          >
                            {workspace.completed ? "Completed" : "In progress"}
                          </span>
                        </td>
                        <td className="px-5 py-4">
                          <div className="flex justify-end gap-1">
                            {isDeleting ? (
                              <span
                                aria-disabled="true"
                                className="rounded-md p-2 text-gray-400"
                              >
                                <ExternalLink size={15} aria-hidden="true" />
                              </span>
                            ) : (
                              <Link
                                href={href}
                                aria-label={`Open ${displayName}`}
                                title="Open workspace"
                                className="rounded-md p-2 text-gray-600 hover:bg-accent-soft/25 hover:text-violet-700"
                              >
                                <ExternalLink size={15} aria-hidden="true" />
                              </Link>
                            )}
                            <button
                              type="button"
                              aria-label={`Duplicate ${displayName}`}
                              title="Duplicate workspace"
                              disabled={isBusy}
                              onClick={() => void duplicate(workspace.thread_id)}
                              className="rounded-md p-2 text-gray-600 hover:bg-accent-soft/25 hover:text-violet-700 disabled:opacity-40"
                            >
                              {isDuplicating ? (
                                <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                              ) : (
                                <Copy size={15} aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete ${displayName}`}
                              title="Delete workspace"
                              disabled={isBusy}
                              onClick={(event) => requestRemove(workspace, event.currentTarget)}
                              className="rounded-md p-2 text-gray-600 hover:bg-red-50 hover:text-red-700 disabled:opacity-40"
                            >
                              {isDeleting ? (
                                <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                              ) : (
                                <Trash2 size={15} aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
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

      {confirmTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-md"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !confirmBusy) closeConfirm();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={confirmTitleId}
        >
          <div
            ref={confirmDialogRef}
            className="glass-panel !bg-white/95 max-h-[90vh] w-full max-w-md overflow-y-auto p-6"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <h2 id={confirmTitleId} className="text-base font-semibold text-gray-900">
                Delete workspace?
              </h2>
              <button
                type="button"
                aria-label="Close confirmation"
                disabled={confirmBusy}
                onClick={closeConfirm}
                className="rounded-md p-1 text-gray-600 hover:bg-white/60 hover:text-gray-900 disabled:opacity-40"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <p className="text-sm text-gray-700">
              Delete <span className="font-semibold text-gray-900">{workspaceLabel(confirmTarget)}</span>{" "}
              and its saved checkpoints? This cannot be undone.
            </p>
            <p className="mt-1 truncate font-mono text-xs text-gray-600">
              {confirmTarget.thread_id}
            </p>
            {confirmError && (
              <p role="alert" className="mt-3 text-xs text-red-700">
                {confirmError}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                ref={confirmCancelRef}
                type="button"
                disabled={confirmBusy}
                onClick={closeConfirm}
                className="btn-ghost disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => void confirmRemove()}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-red-700 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-red-800 disabled:opacity-60"
              >
                {confirmBusy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {confirmBusy ? "Deleting…" : "Delete workspace"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}