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
  UploadCloud,
  type LucideIcon,
} from "lucide-react";
import { useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import type { AgentRole, ProjectStatus, Workspace, WorkspaceEntry } from "@/lib/types";

interface LeftDrawerProps {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  onSelectWorkspace: (id: string) => void;
  onNewWorkspace: () => void;
  onDeleteWorkspace: (id: string) => void;
  entries: WorkspaceEntry[];
  onImportFiles: (files: File[]) => void;
  activeFilters: AgentRole[];
  onToggleFilter: (role: AgentRole) => void;
  onDeploymentClick: () => void;
  onOpenFile: (entry: WorkspaceEntry) => void;
}

const REPO_URL = "https://github.com/broukrutha/AgentSphere";

// Primary application navigation.
const NAV_ITEMS: { id: string; label: string; icon: LucideIcon }[] = [
  { id: "orchestration", label: "Orchestration", icon: Sparkles },
  { id: "registry", label: "Agent Registry", icon: ListTree },
  { id: "workspaces", label: "Workspaces", icon: LayoutGrid },
  { id: "mcp", label: "MCP Servers", icon: Plug },
  { id: "deployment", label: "Deployment", icon: Rocket },
  { id: "logs", label: "Logs", icon: ScrollText },
];

const STATUS_DOT: Record<ProjectStatus, string> = {
  stable: "bg-status-stable",
  active: "bg-status-running",
  attention: "bg-status-pending",
};

// Deterministic, decorative-only project metadata derived from a workspace id
// — mirrors how the original file already showed a static "$0.00" placeholder.
// No real version-control or status data exists on the backend for this yet.
function deriveProjectMeta(id: string): { version: string; status: ProjectStatus } {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  const statuses: ProjectStatus[] = ["stable", "active", "attention"];
  return {
    version: `v${1 + (hash % 4)}.${hash % 10}`,
    status: statuses[hash % statuses.length],
  };
}

// UPDATED (req #5): "Registry Filters" and the "+ New Agent" button have been
// removed from the rendered UI. The Orchestrator picks specialists on its
// own, so a manual agent-role filter row and a manual "create agent" action
// were both dead ends that didn't map to anything the backend does.
//
// `onNewWorkspace`, `activeFilters`, and `onToggleFilter` are kept in the
// props signature (unused below) so `page.tsx` doesn't need to change and
// nothing else that depends on this component's interface breaks; they can
// be dropped from the signature later if/when page.tsx is cleaned up too.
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
}: LeftDrawerProps) {
  const [activeNav, setActiveNav] = useState("orchestration");
  const router = useRouter();

  const handleFileSelection = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length > 0) onImportFiles(files);
    event.target.value = "";
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden bg-transparent">
      <nav className="px-3 pt-3">
        <ul className="space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeNav === item.id;
            return (
              <li key={item.id}>
                <button
                  onClick={() => {
                    setActiveNav(item.id);
                    if (item.id === "registry") router.push("/agents");
                    if (item.id === "workspaces") router.push("/workspaces");
                    if (item.id === "logs") router.push("/logs");
                    if (item.id === "mcp") router.push("/mcp");
                    if (item.id === "deployment") onDeploymentClick();
                  }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                    isActive
                      ? "bg-accent/15 text-accent-soft"
                      : "text-gray-500 hover:bg-card/60 hover:text-gray-700"
                  }`}
                >
                  <Icon size={14} />
                  {item.label}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="mt-4 flex-1 overflow-y-auto px-3">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
            Workspace Files
          </p>
          <span className="text-[10px] text-gray-500">{entries.length}</span>
        </div>
        <div className="grid grid-cols-1 gap-1.5">
          <label className="flex cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-[11px] text-gray-500 transition-colors hover:border-accent/50 hover:text-gray-700">
            <FileUp size={13} />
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
              onClick={() => entry.kind === "file" && onOpenFile(entry)}
              disabled={entry.kind !== "file"}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] text-gray-500 transition-colors enabled:hover:bg-card/60 enabled:hover:text-gray-800 disabled:cursor-default"
            >
              {entry.kind === "folder" ? (
                <UploadCloud size={13} className="shrink-0 text-accent-soft" />
              ) : (
                <FileUp size={13} className="shrink-0 text-gray-500" />
              )}
              <span className="truncate">{entry.path}</span>
            </button>
          ))}
          {entries.length === 0 && (
            <p className="px-2 py-1 text-[11px] text-gray-500">Import files from your device</p>
          )}
        </div>

        {/* Active Projects — same workspaces[] / onSelectWorkspace switching
            logic as before, restyled as a project list with a status dot and
            a decorative version tag (see deriveProjectMeta above). */}
        {/* Replace your existing <p> tag for Active Projects with this: */}
        <div className="mb-1.5 mt-6 px-1 flex items-center justify-between">
          <p className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
            Active Projects
          </p>
          <button
            onClick={onNewWorkspace}
            className="p-1 rounded text-gray-400 hover:text-purple-600 hover:bg-purple-50/50 transition-colors"
            title="Create New Workspace"
          >
            <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
          </button>
        </div>
        <ul className="space-y-1">
          {workspaces.map((ws) => {
            const isActive = ws.id === activeWorkspaceId;
            const meta = deriveProjectMeta(ws.id);
            return (
              <li key={ws.id} className="group flex items-center gap-1">
                <button
                  onClick={() => onSelectWorkspace(ws.id)}
                  className={`flex flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                    isActive
                      ? "bg-card text-gray-800 shadow-glow ring-1 ring-accent/40"
                      : "text-gray-500 hover:bg-card/60 hover:text-gray-700"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[meta.status]}`} />
                  <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-gray-500">{meta.version}</span>
                </button>
                
                {/* THE NEW DELETE BUTTON */}
                <button
                  onClick={(e) => {
                    e.stopPropagation(); // Prevents selecting the workspace when clicking delete
                    onDeleteWorkspace(ws.id);
                  }}
                  className="hidden p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded group-hover:block transition-colors"
                  title="Delete Workspace"
                >
                  <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="flex items-center gap-3 border-t border-white/45 px-3 py-3 text-[11px] text-gray-500">
        <a
          href={`${REPO_URL}#readme`}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1.5 transition-colors hover:text-gray-700"
        >
          <BookOpen size={13} />
          Documentation
        </a>
        <a
          href={`${REPO_URL}/issues`}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1.5 transition-colors hover:text-gray-700"
        >
          <LifeBuoy size={13} />
          Support
        </a>
      </div>
    </aside>
  );
}