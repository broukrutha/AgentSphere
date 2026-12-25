"use client";

import {
  BookOpen,
  FileUp,
  LayoutGrid,
  LifeBuoy,
  ListTree,
  Plug,
  Rocket,
  ScrollText,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { createPortal } from "react-dom";
import type { Workspace, WorkspaceEntry } from "@/lib/types";

interface LeftDrawerProps {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  onSelectWorkspace: (id: string) => void;
  onNewWorkspace: () => void;
  onDeleteWorkspace: (id: string) => void | boolean | Promise<void | boolean>;
  entries: WorkspaceEntry[];
  onImportFiles: (files: File[]) => void;
  onDeploymentClick: () => void;
  onOpenFile: (entry: WorkspaceEntry) => void;
  onCloseMobile?: () => void;
}

const REPO_URL = "https://github.com/broukrutha/AgentSphere";

type NavItem =
  | { id: string; label: string; icon: LucideIcon; href: string }
  | { id: "deployment"; label: string; icon: LucideIcon; href?: undefined };

const NAV_ITEMS: NavItem[] = [
  { id: "orchestration", label: "Orchestration", icon: Sparkles, href: "/" },
  { id: "registry", label: "Agent Registry", icon: ListTree, href: "/agents" },
  { id: "workspaces", label: "Workspaces", icon: LayoutGrid, href: "/workspaces" },
  { id: "mcp", label: "MCP Servers", icon: Plug, href: "/mcp" },
  { id: "deployment", label: "Deployment", icon: Rocket },
  { id: "logs", label: "Logs", icon: ScrollText, href: "/logs" },
];

function isNavActive(pathname: string, item: Extract<NavItem, { href: string }>): boolean {
  if (item.href === "/") {
    return pathname === "/" || pathname.startsWith("/workspace/");
  }
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

export default function LeftDrawer({
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  onNewWorkspace,
  onDeleteWorkspace,
  entries,
  onImportFiles,
  onDeploymentClick,
  onOpenFile,
  onCloseMobile,
}: LeftDrawerProps) {
  const pathname = usePathname() || "/";
  const [confirmTarget, setConfirmTarget] = useState<Workspace | null>(null);
  const [deleting, setDeleting] = useState(false);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [portalReady, setPortalReady] = useState(false);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    setPortalReady(true);
  }, []);

  useEffect(() => {
    if (!confirmTarget) return;
    const raf = window.requestAnimationFrame(() => {
      cancelBtnRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !deleting) {
        event.preventDefault();
        setConfirmTarget(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmTarget, deleting]);

  const closeConfirm = () => {
    if (deleting) return;
    const trigger = returnFocusRef.current;
    setConfirmTarget(null);
    window.requestAnimationFrame(() => {
      trigger?.focus();
    });
  };

  const confirmDelete = async () => {
    if (!confirmTarget || deleting) return;
    const targetId = confirmTarget.id;
    setDeleting(true);
    try {
      const ok = await onDeleteWorkspace(targetId);
      if (ok === false) {
        setDeleting(false);
        return;
      }
      setConfirmTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleFileSelection = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length > 0) onImportFiles(files);
    event.target.value = "";
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden bg-transparent">
      {onCloseMobile && (
        <div className="flex shrink-0 items-center justify-between border-b border-white/45 px-3 py-2.5 md:hidden">
          <span className="text-xs font-semibold text-gray-800">Workspace Menu</span>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="rounded-md p-1.5 text-gray-600 transition-colors hover:bg-white/60 hover:text-gray-900"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      <nav className="px-3 pt-3" aria-label="Primary navigation">
        <ul className="space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            if (!item.href) {
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onDeploymentClick();
                      onCloseMobile?.();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium text-gray-600 transition-colors hover:bg-card/60 hover:text-gray-900"
                  >
                    <Icon size={14} aria-hidden="true" />
                    {item.label}
                  </button>
                </li>
              );
            }
            const isActive = isNavActive(pathname, item);
            return (
              <li key={item.id}>
                <Link
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => onCloseMobile?.()}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium transition-colors ${
                    isActive
                      ? "bg-violet-100 text-violet-700"
                      : "text-gray-600 hover:bg-card/60 hover:text-gray-900"
                  }`}
                >
                  <Icon size={14} aria-hidden="true" />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="mt-4 flex-1 overflow-y-auto px-3">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-gray-600">
            Workspace Files
          </p>
          <span className="text-[10px] tabular-nums text-gray-600">{entries.length}</span>
        </div>
        <div className="grid grid-cols-1 gap-1.5">
          <label className="flex cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-[11px] font-medium text-gray-600 transition-colors focus-within:ring-2 focus-within:ring-accent/50 hover:border-accent/50 hover:text-gray-900">
            <FileUp size={13} aria-hidden="true" />
            Add files
            <input
              type="file"
              multiple
              className="sr-only"
              onChange={handleFileSelection}
            />
          </label>
        </div>

        <div className="mt-2 space-y-0.5 px-1">
          {entries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              title={entry.path}
              onClick={() => {
                if (entry.kind === "file") {
                  onOpenFile(entry);
                  onCloseMobile?.();
                }
              }}
              disabled={entry.kind !== "file"}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] text-gray-600 transition-colors enabled:hover:bg-card/60 enabled:hover:text-gray-900 disabled:cursor-default"
            >
              {entry.kind === "folder" ? (
                <UploadCloud size={13} className="shrink-0 text-violet-700" aria-hidden="true" />
              ) : (
                <FileUp size={13} className="shrink-0 text-gray-600" aria-hidden="true" />
              )}
              <span className="truncate">{entry.path}</span>
            </button>
          ))}
          {entries.length === 0 && (
            <p className="px-2 py-1 text-[11px] text-gray-600">Import files from your device</p>
          )}
        </div>

        <div className="mb-1.5 mt-6 flex items-center justify-between px-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-gray-600">
            Active Projects
          </p>
          <button
            type="button"
            onClick={onNewWorkspace}
            aria-label="New workspace"
            className="rounded p-1 text-gray-600 transition-colors hover:bg-violet-50 hover:text-violet-700"
            title="Create new workspace"
          >
            <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
          </button>
        </div>
        <ul className="space-y-1">
          {workspaces.map((ws) => {
            const isActive = ws.id === activeWorkspaceId;
            return (
              <li key={ws.id} className="group flex items-center gap-1">
                <button
                  type="button"
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => {
                    onSelectWorkspace(ws.id);
                    onCloseMobile?.();
                  }}
                  className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                    isActive
                      ? "bg-card font-medium text-gray-900 shadow-glow ring-1 ring-accent/40"
                      : "text-gray-600 hover:bg-card/60 hover:text-gray-900"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      isActive ? "bg-violet-700" : "bg-gray-400"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate" title={ws.name}>
                    {ws.name}
                  </span>
                </button>

                <button
                  type="button"
                  aria-label={`Delete ${ws.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    returnFocusRef.current = e.currentTarget;
                    setConfirmTarget(ws);
                  }}
                  className="shrink-0 rounded p-1.5 text-gray-600 opacity-0 transition-opacity hover:bg-red-50 hover:text-[#b91c1c] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                  title={`Delete ${ws.name}`}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="flex items-center gap-3 border-t border-white/45 px-3 py-3 text-[11px] text-gray-600">
        <a
          href={`${REPO_URL}#readme`}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 transition-colors hover:text-gray-900"
        >
          <BookOpen size={13} aria-hidden="true" />
          Documentation
          <span className="sr-only"> (opens in new tab)</span>
        </a>
        <a
          href={`${REPO_URL}/issues`}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 transition-colors hover:text-gray-900"
        >
          <LifeBuoy size={13} aria-hidden="true" />
          Support
          <span className="sr-only"> (opens in new tab)</span>
        </a>
      </div>

      {portalReady && confirmTarget && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-sm"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !deleting) closeConfirm();
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descId}
            className="w-full max-w-sm rounded-xl border border-white/60 bg-white p-5 shadow-2xl"
          >
            <h2 id={titleId} className="text-sm font-semibold text-gray-900">
              Delete workspace?
            </h2>
            <p id={descId} className="mt-1.5 text-xs leading-relaxed text-gray-600">
              Permanently delete <span className="font-semibold text-gray-900">{confirmTarget.name}</span> and its
              saved backend state? This action cannot be undone.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                ref={cancelBtnRef}
                type="button"
                disabled={deleting}
                onClick={closeConfirm}
                className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={confirmDelete}
                className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-800 disabled:opacity-50"
              >
                {deleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </aside>
  );
}