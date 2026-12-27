"use client";

import { useRef, type ChangeEvent } from "react";
import {
  BookOpen,
  FileText,
  FileUp,
  LifeBuoy,
  PackageOpen,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useStaggerIn } from "@/hooks/useMotion";
import { timeAgo } from "@/lib/time";
import type { Workspace, WorkspaceEntry } from "@/lib/types";

interface LeftDrawerProps {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  onSelectWorkspace: (id: string) => void;
  onNewWorkspace: () => void;
  onDeleteWorkspace: (workspace: Workspace) => void;
  entries: WorkspaceEntry[];
  onImportFiles: (files: File[]) => void;
  onOpenFile: (entry: WorkspaceEntry) => void;
  /** Undefined until a run has produced files. */
  onExport?: () => void;
  onClose: () => void;
}

const REPO_URL = "https://github.com/broukrutha/AgentSphere";

const ROW = "flex h-11 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-[15px] transition-colors";

export default function LeftDrawer({
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  onNewWorkspace,
  onDeleteWorkspace,
  entries,
  onImportFiles,
  onOpenFile,
  onExport,
  onClose,
}: LeftDrawerProps) {
  const listRef = useRef<HTMLUListElement>(null);
  useStaggerIn(listRef, "[data-stagger]", [workspaces.length]);

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length > 0) onImportFiles(files);
    event.target.value = "";
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <div className="flex h-[var(--head)] shrink-0 items-center justify-between pl-5 pr-3">
        <h2 className="text-[20px] font-bold">Workspace</h2>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close">
          <X size={20} aria-hidden />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-3 pb-4">
        <section aria-labelledby="recent-heading">
          <div className="mb-1.5 flex items-center justify-between pl-2.5">
            <h3 id="recent-heading" className="text-[14px] font-semibold text-ink-muted">
              Switch to
            </h3>
            <button type="button" onClick={onNewWorkspace} className="btn btn-sm btn-ghost">
              <Plus size={14} aria-hidden />
              New
            </button>
          </div>
          <ul ref={listRef} className="space-y-0.5">
            {workspaces.map((ws) => {
              const active = ws.id === activeWorkspaceId;
              return (
                <li key={ws.id} data-stagger className="group relative">
                  <button
                    type="button"
                    onClick={() => onSelectWorkspace(ws.id)}
                    aria-current={active ? "true" : undefined}
                    title={ws.name}
                    className={`${ROW} !h-[52px] pr-11 ${
                      active ? "bg-accent-soft font-semibold text-ink" : "text-ink-soft hover:bg-surface-sunken hover:text-ink"
                    }`}
                  >
                    <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-line-strong"}`} />
                    <span className="min-w-0">
                      <span className="block truncate leading-snug">{ws.name}</span>
                      <span className="block truncate text-[13px] font-normal leading-snug text-ink-muted">
                        {ws.usedAt ? timeAgo(ws.usedAt) : "Not started"}
                      </span>
                    </span>
                  </button>
                  {/* Visible on hover, on keyboard focus, and always on touch. */}
                  <button
                    type="button"
                    onClick={() => onDeleteWorkspace(ws)}
                    aria-label={`Delete ${ws.name}`}
                    title="Delete workspace"
                    className="icon-btn icon-btn--danger absolute right-0.5 top-1/2 !h-10 !w-10 -translate-y-1/2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <Trash2 size={15} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="files-heading">
          <div className="flex h-8 items-center justify-between px-2.5">
            <h3 id="files-heading" className="text-[14px] font-semibold text-ink-muted">
              Files
            </h3>
            {entries.length > 0 && <span className="font-mono text-meta text-ink-muted">{entries.length}</span>}
          </div>
          <label className="mb-1 flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong text-[15px] font-medium text-ink-muted transition-colors focus-within:border-accent hover:border-accent/70 hover:text-ink">
            <FileUp size={16} aria-hidden />
            Add files
            <input type="file" multiple className="sr-only" onChange={onFiles} />
          </label>
          {entries.length === 0 ? (
            <p className="px-2.5 pt-1.5 text-[14px] leading-relaxed text-ink-muted">
              Agents read the text files you add. Files they write show up here too.
            </p>
          ) : (
            <ul>
              {entries.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    title={entry.path}
                    onClick={() => onOpenFile(entry)}
                    className="flex h-11 w-full items-center gap-2.5 rounded-xl px-2.5 text-left font-mono text-[14px] text-ink-soft transition-colors hover:bg-surface-sunken hover:text-ink"
                  >
                    <FileText size={15} className="shrink-0 text-ink-muted" aria-hidden />
                    <span className="truncate">{entry.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {onExport && (
            <button type="button" onClick={onExport} className="btn btn-ghost mt-2 w-full">
              <PackageOpen size={16} aria-hidden />
              Export result
            </button>
          )}
        </section>
      </div>

      <div className="flex items-center gap-1 border-t border-line p-2 text-[14px] text-ink-muted">
        {[
          { href: `${REPO_URL}#readme`, label: "Docs", Icon: BookOpen },
          { href: `${REPO_URL}/issues`, label: "Support", Icon: LifeBuoy },
        ].map(({ href, label, Icon }) => (
          <a
            key={label}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="flex h-11 items-center gap-2 rounded-xl px-2.5 transition-colors hover:bg-surface-sunken hover:text-ink"
          >
            <Icon size={16} aria-hidden />
            {label}
          </a>
        ))}
      </div>
    </div>
  );
}
