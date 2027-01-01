"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Copy, Loader2, Plus, RefreshCcw, Search, Trash2 } from "lucide-react";
import LoadError from "@/components/LoadError";
import Page from "@/components/Page";
import { useGlide, useStaggerIn } from "@/hooks/useMotion";
import { reasonOf } from "@/lib/api";
import { draftIds, forgetWorkspace, loadDraft } from "@/lib/promptDraft";
import { fullDate, timeAgo } from "@/lib/time";
import { toast } from "@/lib/toast";
import {
  UNTITLED,
  deleteWorkspace,
  duplicateWorkspace,
  listWorkspaces,
  makeWorkspaceId,
  nameFromPrompt,
  saveWorkspaceName,
  workspaceStatus,
  type SavedWorkspace,
} from "@/lib/workspaceApi";

const ConfirmDialog = dynamic(() => import("@/components/ConfirmDialog"), { ssr: false });
const NewWorkspaceModal = dynamic(() => import("@/components/NewWorkspaceModal"), { ssr: false });

type WorkspaceRow = SavedWorkspace & { hasDraft?: boolean; localOnly?: boolean };

function withDrafts(saved: SavedWorkspace[]): WorkspaceRow[] {
  const ids = new Set(draftIds());
  const rows = saved.map((ws) => ({ ...ws, hasDraft: ids.delete(ws.thread_id) }));
  const local = Array.from(ids, (id) => ({
    thread_id: id, name: nameFromPrompt(loadDraft(id)?.text ?? ""),
    created_at: null, tokens: 0, completed: false, hasDraft: true, localOnly: true,
  }));
  return [...local, ...rows];
}

const ROW = "grid items-center gap-x-3 lg:grid-cols-[minmax(0,1fr)_180px_124px_118px_92px]";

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
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[] | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("");
  const [copying, setCopying] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<WorkspaceRow | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  useStaggerIn(listRef, "[data-stagger]", [workspaces]);
  const glide = useGlide(listRef, "[data-stagger]", [workspaces, filter]);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setWorkspaces(withDrafts(await listWorkspaces()));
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
    if (deleting.localOnly) forgetWorkspace(deleting.thread_id);
    else await deleteWorkspace(deleting.thread_id);
    glide();
    setWorkspaces((items) => items?.filter((item) => item.thread_id !== deleting.thread_id) ?? null);
    toast(`Deleted “${deleting.name || UNTITLED}”`, "success");
  };

  const all = workspaces ?? [];
  const savedCount = all.filter((ws) => !ws.localOnly).length;
  const wanted = filter.trim().toLowerCase();
  const shown = wanted
    ? all.filter((ws) => `${ws.name || UNTITLED} ${ws.thread_id}`.toLowerCase().includes(wanted))
    : all;
  const tokens = all.reduce((sum, ws) => sum + (Number(ws.tokens) || 0), 0);

  return (
    <Page
      title="Workspaces"
      intro={
        workspaces && savedCount > 0
          ? `${savedCount} saved, ${all.filter((ws) => ws.completed).length} completed, ${tokens.toLocaleString()} tokens used.`
          : all.length ? "Drafts stay in this tab until you run or discard them."
          : "Open a saved workspace or start a new one."
      }
      action={
        <button type="button" className="btn btn-primary" onClick={openNew}>
          <Plus size={19} strokeWidth={2.4} aria-hidden /> New workspace
        </button>
      }
    >
      <Suspense>
        <OpenFromUrl onNew={openNew} />
      </Suspense>

      <section aria-label="Saved workspaces" className="mt-8">
        <div className="flex items-center gap-2">
          <label className="search min-w-0 flex-1">
            <Search size={19} className="shrink-0" aria-hidden />
            <input
              type="search"
              value={filter}
              onChange={(event) => {
                glide();
                setFilter(event.target.value);
              }}
              aria-label="Filter workspaces"
              placeholder="Search by name or ID"
            />
          </label>
          <button type="button" aria-label="Refresh workspaces" title="Refresh" disabled={refreshing} onClick={() => void load()} className="icon-btn">
            <RefreshCcw size={18} className={refreshing ? "animate-spin" : ""} aria-hidden />
          </button>
        </div>

        {error ? (
          <LoadError message={error} onRetry={() => void load()} />
        ) : (
          <>
            <ul ref={listRef} aria-busy={workspaces === null} className="mt-4 border-b border-line [&>:first-child]:border-t-0">
              {workspaces === null &&
                Array.from({ length: 5 }, (_, i) => (
                  <li key={i} aria-hidden className={`${ROW} h-[73px] border-t border-line`}>
                    <div className="skeleton h-5 w-64 max-w-full" />
                  </li>
                ))}
              {shown.map((ws) => {
                const name = ws.name || UNTITLED;
                const when = ws.updated_at ?? ws.created_at;
                const tokensUsed = Number(ws.tokens) || 0;
                const status = workspaceStatus(ws);
                return (
                  <li
                    key={ws.thread_id}
                    data-stagger
                    className={`${ROW} list-row max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:gap-y-2`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {/* The link covers the row, and opens in a new tab like any link. */}
                      <Link
                        href={`/workspace/${encodeURIComponent(ws.thread_id)}`}
                        title={ws.thread_id}
                        className="row-link block truncate text-[15px] font-semibold leading-snug"
                      >
                        {name}
                      </Link>
                      {ws.hasDraft && <span className="shrink-0 text-xs font-medium text-accent-fg">Draft</span>}
                    </div>
                    <p className="row-soft text-[14px] tabular-nums max-lg:order-3 max-md:text-[14px]">
                      {ws.localOnly && "This tab only"}
                      {when ? <time dateTime={when} title={fullDate(when)}>{timeAgo(when)}</time> : null}
                      {tokensUsed > 0 && <span className="lg:hidden"> · {tokensUsed.toLocaleString()} tokens</span>}
                    </p>
                    <p className="text-right text-[14px] font-medium tabular-nums max-lg:hidden">
                      {tokensUsed > 0 && (
                        <>
                          {tokensUsed.toLocaleString()}
                          <span className="row-soft text-[13px] font-normal"> tokens</span>
                        </>
                      )}
                    </p>
                    <p className="flex max-lg:order-4 max-lg:justify-end">
                      {!ws.localOnly && <span className={`status-pill status-pill--${status.tone}`}>{status.label}</span>}
                    </p>
                    <div className="relative z-10 flex justify-end max-lg:order-2">
                      {!ws.localOnly && <button type="button" aria-label={`Duplicate ${name}`} title="Duplicate" disabled={copying === ws.thread_id} onClick={() => void duplicate(ws.thread_id)} className="icon-btn">
                        {copying === ws.thread_id ? <Loader2 size={18} className="animate-spin" aria-hidden /> : <Copy size={18} aria-hidden />}
                      </button>}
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
                        <Trash2 size={18} aria-hidden />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {workspaces !== null && shown.length === 0 && (
              <div className="py-12">
                <p className="headline">{wanted ? `Nothing matches “${filter.trim()}”` : "No workspaces yet"}</p>
                <p className="mt-2 text-[15px] text-ink-soft">{wanted ? "Try part of a name, or clear the filter." : "Create one and give the agents a goal."}</p>
                {wanted && (
                  <button type="button" onClick={() => setFilter("")} className="btn btn-ghost mt-5">
                    Clear the filter
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>

      <NewWorkspaceModal
        open={creating}
        defaultName={`Workspace ${all.length + 1}`}
        onClose={() => setCreating(false)}
        onConfirm={create}
      />
      <ConfirmDialog
        open={confirmOpen}
        title={deleting?.localOnly ? "Delete draft?" : "Delete workspace?"}
        description={deleting?.localOnly
          ? "This will remove the unsent prompt from this tab."
          : `“${deleting?.name || UNTITLED}”, its runs and its saved results will be deleted. This cannot be undone.`}
        confirmLabel={deleting?.localOnly ? "Delete draft" : "Delete workspace"}
        onClose={() => setConfirmOpen(false)}
        onConfirm={remove}
      />
    </Page>
  );
}
