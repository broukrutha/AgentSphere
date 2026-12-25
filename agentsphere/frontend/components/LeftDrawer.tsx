"use client";

import Link from "next/link";
import { useRef, type ChangeEvent } from "react";
import {
  BookOpen,
  FileText,
  FileUp,
  LayoutGrid,
  LifeBuoy,
  PackageOpen,
  Plug,
  Plus,
  ScrollText,
  Trash2,
  Users,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useStaggerIn } from "@/hooks/useMotion";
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
}

const REPO_URL = "https://github.com/broukrutha/AgentSphere";

const PAGES: { href: string; label: string; icon: LucideIcon }[] = [
  { href: "/workspaces", label: "Workspaces", icon: LayoutGrid },
  { href: "/agents", label: "Agent Registry", icon: Users },
  { href: "/mcp", label: "MCP Servers", icon: Plug },
  { href: "/logs", label: "Logs", icon: ScrollText },
];

const ROW = "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] transition-colors max-lg:h-10";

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
}: LeftDrawerProps) {
  const listRef = useRef<HTMLUListElement>(null);
  useStaggerIn(listRef, "[data-stagger]", [workspaces.length]);

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length > 0) onImportFiles(files);
    event.target.value = "";
  };

  return (
    <div className="panel flex h-full w-full flex-col overflow-hidden">
      <nav aria-label="Main" className="border-b border-line p-2.5">
        <ul className="space-y-0.5">
          <li>
            <span aria-current="page" className={`${ROW} bg-accent-soft font-medium text-accent-fg`}>
              <Workflow size={15} aria-hidden />
              Orchestration
            </span>
          </li>
          {PAGES.map(({ href, label, icon: Icon }) => (
            <li key={href}>
              <Link href={href} className={`${ROW} text-ink-soft hover:bg-surface-sunken hover:text-ink`}>
                <Icon size={15} className="text-ink-muted" aria-hidden />
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-2.5">
        <section aria-labelledby="recent-heading">
          <div className="flex items-center justify-between pl-2.5">
            <h2 id="recent-heading" className="eyebrow">
              Recent
            </h2>
            <button type="button" onClick={onNewWorkspace} className="icon-btn" aria-label="New workspace" title="New workspace">
              <Plus size={15} aria-hidden />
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
                    className={`${ROW} pr-10 ${
                      active ? "bg-surface-sunken font-medium text-ink" : "text-ink-soft hover:bg-surface-sunken hover:text-ink"
                    }`}
                  >
                    <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-line-strong"}`} />
                    <span className="truncate">{ws.name}</span>
                  </button>
                  {/* Visible on hover, on keyboard focus, and always on touch. */}
                  <button
                    type="button"
                    onClick={() => onDeleteWorkspace(ws)}
                    aria-label={`Delete ${ws.name}`}
                    title="Delete workspace"
                    className="icon-btn icon-btn--danger absolute right-0.5 top-1/2 !h-8 !w-8 -translate-y-1/2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <Trash2 size={13} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="files-heading">
          <div className="flex h-8 items-center justify-between px-2.5">
            <h2 id="files-heading" className="eyebrow">
              Files
            </h2>
            {entries.length > 0 && <span className="font-mono text-meta text-ink-muted">{entries.length}</span>}
          </div>
          <label className="mb-1 flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong text-[13px] text-ink-muted transition-colors focus-within:border-accent hover:border-accent/70 hover:text-ink max-lg:h-11">
            <FileUp size={14} aria-hidden />
            Add files
            <input type="file" multiple className="sr-only" onChange={onFiles} />
          </label>
          {entries.length === 0 ? (
            <p className="px-2.5 pt-1.5 text-xs leading-relaxed text-ink-muted">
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
                    className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left font-mono text-xs text-ink-soft transition-colors hover:bg-surface-sunken hover:text-ink max-lg:h-10"
                  >
                    <FileText size={13} className="shrink-0 text-ink-muted" aria-hidden />
                    <span className="truncate">{entry.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {onExport && (
            <button type="button" onClick={onExport} className="btn btn-sm btn-ghost mt-2 w-full">
              <PackageOpen size={13} aria-hidden />
              Export result
            </button>
          )}
        </section>
      </div>

      <div className="flex items-center gap-1 border-t border-line p-2 text-xs text-ink-muted">
        {[
          { href: `${REPO_URL}#readme`, label: "Docs", Icon: BookOpen },
          { href: `${REPO_URL}/issues`, label: "Support", Icon: LifeBuoy },
        ].map(({ href, label, Icon }) => (
          <a
            key={label}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 transition-colors hover:bg-surface-sunken hover:text-ink"
          >
            <Icon size={13} aria-hidden />
            {label}
          </a>
        ))}
      </div>
    </div>
  );
}
