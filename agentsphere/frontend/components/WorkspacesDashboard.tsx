"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Copy, LayoutGrid, Loader2, Plus, RefreshCcw, Search, Trash2 } from "lucide-react";
import LoadError from "@/components/LoadError";
import PageHeader from "@/components/PageHeader";
import PageNav from "@/components/PageNav";
import { useGlide, useStaggerIn } from "@/hooks/useMotion";
import { reasonOf } from "@/lib/api";
import { toast } from "@/lib/toast";
import {
  UNTITLED,
  deleteWorkspace,
  duplicateWorkspace,
  listWorkspaces,
  makeWorkspaceId,
  saveWorkspaceName,
  type SavedWorkspace,
} from "@/lib/workspaceApi";

const ConfirmDialog = dynamic(() => import("@/components/ConfirmDialog"), { ssr: false });
const NewWorkspaceModal = dynamic(() => import("@/components/NewWorkspaceModal"), { ssr: false });

const ROW = "grid items-center gap-x-4 px-4 md:grid-cols-[minmax(0,1fr)_170px_100px_120px_84px] md:px-5";

const formatDate = (value: string | null) =>
  value ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "No runs yet";

/** Opens the dialog for links to /workspaces?new=1 (command palette). */
function OpenFromUrl({ onNew }: { onNew: () => void }) {
  const router = useRouter();
  const wanted = useSearchParams().has("new");
  useEffect(() => {
    if (!wanted) return;
    onNew();
    router.replace("/workspaces");
  }, [wanted, onNew, router]);
  return null;
}

export default function WorkspacesDashboard() {
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<SavedWorkspace[] | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("");
  const [copying, setCopying] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<SavedWorkspace | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  useStaggerIn(listRef, "[data-stagger]", [workspaces]);
  const glide = useGlide(listRef, "[data-stagger]", [workspaces, filter]);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setWorkspaces(await listWorkspaces());
      setError("");
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openNew = useCallback(() => setCreating(true), []);

  const create = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name);
    router.push(`/workspace/${encodeURIComponent(id)}`);
  };

  const duplicate = async (id: string) => {
    setCopying(id);
    try {
      router.push(`/workspace/${encodeURIComponent(await duplicateWorkspace(id))}`);
    } catch (err) {
      toast(reasonOf(err), "error");
      setCopying(null);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    await deleteWorkspace(deleting.thread_id);
    glide();
    setWorkspaces((items) => items?.filter((item) => item.thread_id !== deleting.thread_id) ?? null);
    toast(`Deleted “${deleting.name || UNTITLED}”`, "success");
  };

  const all = workspaces ?? [];
  const wanted = filter.trim().toLowerCase();
  const shown = wanted
    ? all.filter((ws) => `${ws.name || UNTITLED} ${ws.thread_id}`.toLowerCase().includes(wanted))
    : all;
  const tokens = all.reduce((sum, ws) => sum + (Number(ws.tokens) || 0), 0);

  return (
    <main className="app-canvas p-3 sm:p-5 md:p-8">
      <Suspense>
        <OpenFromUrl onNew={openNew} />
      </Suspense>
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <PageHeader
          title="Workspaces"
          description={
            workspaces && all.length > 0
              ? `${all.length} saved, ${all.filter((ws) => ws.completed).length} completed, ${tokens.toLocaleString()} tokens used.`
              : "Every run is saved here, so you can come back to it."
          }
        >
          <button type="button" className="btn btn-primary" onClick={openNew}>
            <Plus size={16} aria-hidden /> New workspace
          </button>
        </PageHeader>

        <section data-reveal="up" aria-label="Saved workspaces" className="panel overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line p-2.5">
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[9px] px-2.5 text-ink-muted focus-within:bg-surface-raised">
              <Search size={15} className="shrink-0" aria-hidden />
              <input
                type="search"
                value={filter}
                onChange={(event) => {
                  glide();
                  setFilter(event.target.value);
                }}
                aria-label="Filter workspaces"
                placeholder="Filter by name or id"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-muted focus-visible:outline-none"
              />
            </label>
            <button
              type="button"
              aria-label="Refresh workspaces"
              title="Refresh"
              disabled={refreshing}
              onClick={() => void load()}
              className="icon-btn"
            >
              <RefreshCcw size={15} className={refreshing ? "animate-spin" : ""} aria-hidden />
            </button>
          </div>

          {error ? (
            <LoadError message={error} onRetry={() => void load()} />
          ) : (
            <>
              <div aria-hidden className={`eyebrow hidden h-10 border-b border-line bg-surface-raised md:grid ${ROW}`}>
                <span>Name</span>
                <span>Created</span>
                <span className="text-right">Tokens</span>
                <span>Status</span>
                <span />
              </div>
              <ul ref={listRef} aria-busy={workspaces === null} className="divide-y divide-line">
                {workspaces === null &&
                  Array.from({ length: 6 }, (_, i) => (
                    <li key={i} aria-hidden className={`${ROW} h-[69px]`}>
                      <div>
                        <div className="skeleton h-3 w-40" />
                        <div className="skeleton mt-2 h-2.5 w-56 max-w-full" />
                      </div>
                    </li>
                  ))}
                {shown.map((ws) => {
                  const name = ws.name || UNTITLED;
                  return (
                    <li key={ws.thread_id} data-stagger className={`${ROW} relative py-3.5 transition-colors hover:bg-surface-raised max-md:grid-cols-[1fr_auto] max-md:gap-y-2`}>
                      <div className="min-w-0">
                        {/* The link covers the row, and opens in a new tab like any link. */}
                        <Link
                          href={`/workspace/${encodeURIComponent(ws.thread_id)}`}
                          className="block truncate text-sm font-medium text-ink after:absolute after:inset-0 focus-visible:!outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:outline-offset-[-2px] focus-visible:after:outline-accent-fg"
                        >
                          {name}
                        </Link>
                        <p className="mt-0.5 truncate font-mono text-meta text-ink-muted">{ws.thread_id}</p>
                      </div>
                      <p className="text-[13px] text-ink-soft max-md:order-3 max-md:text-xs max-md:text-ink-muted">{formatDate(ws.created_at)}</p>
                      <p className="text-right font-mono text-[13px] tabular-nums text-ink-soft max-md:hidden">
                        {(Number(ws.tokens) || 0).toLocaleString()}
                      </p>
                      <p className="flex max-md:order-4 max-md:justify-end">
                        <span className={`status-pill ${ws.completed ? "status-pill--success" : "status-pill--idle"}`}>
                          {ws.completed ? "Completed" : "In progress"}
                        </span>
                      </p>
                      <div className="relative z-10 flex justify-end max-md:order-2">
                        <button
                          type="button"
                          aria-label={`Duplicate ${name}`}
                          title="Duplicate"
                          disabled={copying === ws.thread_id}
                          onClick={() => void duplicate(ws.thread_id)}
                          className="icon-btn"
                        >
                          {copying === ws.thread_id ? (
                            <Loader2 size={15} className="animate-spin" aria-hidden />
                          ) : (
                            <Copy size={15} aria-hidden />
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${name}`}
                          title="Delete"
                          onClick={() => {
                            setDeleting(ws);
                            setConfirmOpen(true);
                          }}
                          className="icon-btn icon-btn--danger"
                        >
                          <Trash2 size={15} aria-hidden />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {workspaces !== null && shown.length === 0 && (
                <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-accent-soft text-accent-fg">
                    {wanted ? <Search size={18} aria-hidden /> : <LayoutGrid size={18} aria-hidden />}
                  </div>
                  <p className="text-[13px] text-ink-soft">
                    {wanted ? `Nothing matches “${filter.trim()}”.` : "No workspaces yet. Create one and give the agents a goal."}
                  </p>
                  {wanted ? (
                    <button type="button" onClick={() => setFilter("")} className="btn btn-ghost">
                      Clear filter
                    </button>
                  ) : (
                    <button type="button" onClick={openNew} className="btn btn-primary">
                      New workspace
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <NewWorkspaceModal
        open={creating}
        defaultName={`Workspace ${all.length + 1}`}
        onClose={() => setCreating(false)}
        onConfirm={create}
      />
      <ConfirmDialog
        open={confirmOpen}
        title="Delete workspace?"
        description={`“${deleting?.name || UNTITLED}”, its runs and its saved results will be deleted. This cannot be undone.`}
        confirmLabel="Delete workspace"
        onClose={() => setConfirmOpen(false)}
        onConfirm={remove}
      />
    </main>
  );
}
