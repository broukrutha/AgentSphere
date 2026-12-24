"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import TopNav from "@/components/TopNav";
import LeftDrawer from "@/components/LeftDrawer";
import CenterCanvas from "@/components/CenterCanvas";
import OutputPanel from "@/components/OutputPanel";
import { useAgentSocket } from "@/hooks/useAgentSocket";
import { useLlmHealth } from "@/hooks/useLlmHealth";
import type { AgentRole, Workspace, WorkspaceEntry } from "@/lib/types";
import { parseFinalArtifact } from "@/lib/inferFilename";
import NewWorkspaceModal from "@/components/NewWorkspaceModal";
import { saveWorkspaceName, fetchWorkspaceName } from "@/lib/workspaceApi";

function makeWorkspaceId(): string {
  // crypto.randomUUID() closes off casual guessing/enumeration of another
  // workspace's id (Math.random()-based ids gave ~2 billion possibilities
  // and were used directly as the Postgres checkpoint thread key with no
  // server-side ownership check — see main.py note).
  return `ws_${crypto.randomUUID()}`;
}

// FIX (root cause of the recurring hydration mismatches): this file used to
// compute `INITIAL_WORKSPACE.id` at module scope via `crypto.randomUUID()`.
// Next.js evaluates this module *independently* on the server (to produce
// the initial HTML) and in the browser (to hydrate it) — so that call
// produced two genuinely different random IDs in each environment. Every
// piece of UI derived from that ID (e.g. LeftDrawer's status-dot color,
// which hashes the workspace id) was therefore *correctly* rendering
// differently server vs. client, because the ID itself was never the same
// value to begin with — not a rendering bug, a "generated different data on
// each side" bug.
//
// Fix: never generate anything random at module scope for SSR'd content.
// SSR_PLACEHOLDER_ID is a fixed, deterministic string used for the very
// first render on *both* server and client, so hydration always matches.
// The real random id (or a saved one from localStorage) is only generated
// client-side, after mount, inside a useEffect below — which causes a
// normal post-hydration re-render, not a mismatch.
const SSR_PLACEHOLDER_ID = "ws_pending";

const INITIAL_WORKSPACE: Workspace = {
  id: SSR_PLACEHOLDER_ID,
  name: "Untitled Workspace",
  createdAt: 0,
};

// whitelist of extensions we know are safe to read as text.
// Anything not matching this list (and not a text/* or +json/+xml MIME type)
// is treated as binary and skipped, instead of blindly calling file.text()
// on it — which can hang/crash the tab on large binaries or images.
const TEXT_FILE_EXTENSIONS = [
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss", ".less",
  ".yml", ".yaml", ".xml", ".toml", ".ini", ".env",
  ".sh", ".bash", ".sql", ".log",
];

// FIX: uploaded file content was re-joined and resent in full on *every*
// prompt for the entire life of the workspace, with no size cap — large or
// numerous files eventually blow past the orchestrator/specialist model
// context windows. Cap the combined size and truncate with a visible marker
// rather than silently overflowing the request.
const MAX_FILE_CONTEXT_CHARS = 300_000;

function isTextFile(file: File): boolean {
  const type = file.type.toLowerCase();
  if (type.startsWith("text/")) return true;
  if (type === "application/json" || type.endsWith("+json")) return true;
  if (type === "application/xml" || type.endsWith("+xml")) return true;

  const lowerName = file.name.toLowerCase();
  return TEXT_FILE_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
}

interface WorkspacePageProps {
  initialWorkspaceId?: string;
}

export default function WorkspacePage({ initialWorkspaceId }: WorkspacePageProps) {
  // FIX (hydration mismatch): the server has no `window`/`localStorage`, so
  // it always renders INITIAL_WORKSPACE. Reading localStorage inside the
  // useState initializer meant the *client's first render* (the one React
  // diffs against the server's HTML for hydration) could immediately differ
  // — e.g. server renders "Untitled Workspace", client renders a
  // previously-saved "Workspace 2". React then discards and rebuilds the
  // whole tree client-side, which force-remounts useAgentSocket and tears
  // down any in-flight WebSocket connection (that's what was surfacing as
  // "WebSocket is closed before the connection is established").
  //
  // Fix: keep the first render identical on server and client (deterministic
  // default), then apply the real localStorage value *after* mount in an
  // effect — a normal, hydration-safe re-render instead of a mismatch.
  const routeWorkspace = initialWorkspaceId
    ? { id: initialWorkspaceId, name: "Untitled Workspace", createdAt: 0 }
    : INITIAL_WORKSPACE;
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(routeWorkspace.id);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([
    routeWorkspace,
  ]);

  useEffect(() => {
    if (initialWorkspaceId) {
      localStorage.setItem("agentsphere_active_workspace", initialWorkspaceId);
      return;
    }

    const saved = localStorage.getItem("agentsphere_active_workspace");
    const resolvedId = saved || makeWorkspaceId();

    setActiveWorkspaceId(resolvedId);
    setWorkspaces([{ id: resolvedId, name: "Untitled Workspace", createdAt: Date.now() }]);

    if (!saved) {
      localStorage.setItem("agentsphere_active_workspace", resolvedId);
    }
    // Runs once on mount only — this is specifically the client-only catch-up
    // step described above (resolving the placeholder id into a real one),
    // not meant to re-run on every render.
  }, [initialWorkspaceId]);


  const [workspaceEntries, setWorkspaceEntries] = useState<Record<string, WorkspaceEntry[]>>({});
  const [deploymentRequest, setDeploymentRequest] = useState(0);
  const [openedFile, setOpenedFile] = useState<WorkspaceEntry | null>(null);
  const [activeFilters, setActiveFilters] = useState<AgentRole[]>([]);

  // Sizing & visibility state for the right panel
  const [outputWidth, setOutputWidth] = useState<number | null>(null);
  const [isOutputOpen, setIsOutputOpen] = useState(true);
  const [isNameModalOpen, setIsNameModalOpen] = useState(false);
  const [outputSide, setOutputSide] = useState<"left" | "right">("right");
  const outputWrapRef = useRef<HTMLDivElement>(null);

  // Read the saved side after mount (not in useState) to avoid a hydration mismatch.
  useEffect(() => {
    const saved = localStorage.getItem("agentsphere_output_side");
    if (saved === "left" || saved === "right") setOutputSide(saved);
  }, []);

  const swapOutputSide = () =>
    setOutputSide((prev) => {
      const next = prev === "right" ? "left" : "right";
      localStorage.setItem("agentsphere_output_side", next);
      return next;
    });

  // Load the saved name for whichever workspace is active.
  useEffect(() => {
    if (!activeWorkspaceId || activeWorkspaceId === SSR_PLACEHOLDER_ID) return;
    let cancelled = false;
    fetchWorkspaceName(activeWorkspaceId).then((name) => {
      if (cancelled || !name) return;
      setWorkspaces((prev) =>
        prev.map((ws) => (ws.id === activeWorkspaceId ? { ...ws, name } : ws))
      );
    });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId]);

  const {
    connectionStatus,
    agentTimeline,
    specialistResults,
    finalArtifact,
    isFinalReady,
    logs,
    tokens,
    latencyMs,
    isRunning,
    sendPrompt,
    sendAction,
    previousDrafts,
    pendingApprovalNodes,
    executionPlan,
    sendCancel,
    live,
  } = useAgentSocket(activeWorkspaceId);
  const health = useLlmHealth(connectionStatus === "connected");

  // Agents from the finished run that can be refined one at a time
  // (repeat runs show up as "coder__1"; refine targets the agent itself).
  const refineTargets = useMemo(
    () =>
      isFinalReady && !isRunning
        ? Array.from(new Set(specialistResults.map((r) => r.id.split("__")[0])))
        : [],
    [isFinalReady, isRunning, specialistResults]
  );

  useEffect(() => {
    if (!isFinalReady || !finalArtifact.trim()) return;
    const generatedFiles = parseFinalArtifact(finalArtifact);
    if (generatedFiles.length === 0) return;

    setWorkspaceEntries((previous) => {
      const current = previous[activeWorkspaceId] ?? [];
      const byPath = new Map(current.map((entry) => [entry.path, entry]));
      for (const file of generatedFiles) {
        const existing = byPath.get(file.path) ?? current.find(
          (entry) => entry.kind === "file" && entry.name === file.path.split("/").pop()
        );
        if (existing && existing.path !== file.path) byPath.delete(existing.path);
        byPath.set(file.path, {
          id: existing?.id ?? `file_${crypto.randomUUID()}`,
          name: file.path.split("/").pop() || file.path,
          path: file.path,
          kind: "file",
          size: new Blob([file.content]).size,
          content: file.content,
        });
      }
      return { ...previous, [activeWorkspaceId]: Array.from(byPath.values()) };
    });
  }, [activeWorkspaceId, finalArtifact, isFinalReady]);

  const handleCreateWorkspace = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name); // throws -> modal shows the error

    const ws: Workspace = { id, name, createdAt: Date.now() };
    setWorkspaces((prev) => [...prev, ws]);
    setActiveWorkspaceId(ws.id);
    if (typeof window !== "undefined") {
      localStorage.setItem("agentsphere_active_workspace", ws.id);
    }
  };

  const handleDeleteWorkspace = async (idToDelete: string) => {
    const API_BASE_URL =
      process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

    try {
      const response = await fetch(
        `${API_BASE_URL}/workspace/${encodeURIComponent(idToDelete)}`,
        { method: "DELETE" }
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(detail || `Delete failed with HTTP ${response.status}`);
      }
    } catch (error) {
      console.error("Failed to delete workspace from backend:", error);
      window.alert(
        error instanceof Error
          ? error.message
          : "Failed to delete workspace. Please try again."
      );
      return;
    }

    setWorkspaceEntries((prev) => {
      const next = { ...prev };
      delete next[idToDelete];
      return next;
    });

    // Compute the next list and active id outside the state updater: updaters
    // must be pure (React StrictMode runs them twice), so they must not call
    // other setters or touch localStorage.
    const remaining = workspaces.filter((ws) => ws.id !== idToDelete);
    if (activeWorkspaceId === idToDelete) {
      const fallback: Workspace = remaining[0] ?? {
        id: makeWorkspaceId(),
        name: "Untitled Workspace",
        createdAt: Date.now(),
      };
      if (remaining.length === 0) remaining.push(fallback);
      setActiveWorkspaceId(fallback.id);
      localStorage.setItem("agentsphere_active_workspace", fallback.id);
    }
    setWorkspaces(remaining);
  };

  const handleToggleFilter = (role: AgentRole) => {
    setActiveFilters((prev) =>
      prev.includes(role)
        ? prev.filter((r) => r !== role)
        : [...prev, role]
    );
  };

  const handleDeploymentClick = () => {
    setIsOutputOpen(true);
    setDeploymentRequest((value) => value + 1);
  };

  const handleImportFiles = async (files: File[]) => {
    // Only read file content for text-based files. Binary files (images,
    // archives, PDFs, etc.) are still listed in the workspace tree for
    // visibility, but their `content` stays undefined so we never call the
    // (potentially thread-blocking / crash-prone) file.text() on them, and
    // they're naturally excluded from fileContext downstream.
    const filePromises = files.map(async (file) => {
      const relativePath = file.webkitRelativePath || file.name;
      const readable = isTextFile(file);

      return {
        id: `file_${crypto.randomUUID()}`,
        name: file.name,
        path: relativePath,
        kind: "file" as const,
        size: file.size,
        content: readable ? await file.text() : undefined,
      };
    });

    const importedEntries = await Promise.all(filePromises);

    setWorkspaceEntries((prev) => ({
      ...prev,
      [activeWorkspaceId]: [
        ...(prev[activeWorkspaceId] ?? []),
        ...importedEntries,
      ],
    }));
  };

  // Output panel resize logic — measures the panel itself, so it works on either side.
  const resizeOutput = (clientX: number) => {
    const rect = outputWrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const minWidth = 280;
    const maxWidth = Math.min(600, window.innerWidth * 0.5);
    const raw = outputSide === "right" ? rect.right - clientX : clientX - rect.left;
    setOutputWidth(Math.min(maxWidth, Math.max(minWidth, raw)));
  };

  const resizeOutputBy = (delta: number) => {
    const currentWidth = outputWidth ?? window.innerWidth * 0.35;
    const minWidth = 280;
    const maxWidth = Math.min(600, window.innerWidth * 0.5);

    setOutputWidth(
      Math.min(maxWidth, Math.max(minWidth, currentWidth + delta))
    );
  };

  return (
    <main className="app-canvas relative h-screen overflow-hidden p-3 md:p-4 lg:p-5">
      {/* Top navigation */}
      <div data-reveal="down" className="absolute inset-x-3 top-3 z-30 md:inset-x-4 md:top-4 lg:inset-x-5 lg:top-5">
        <TopNav
          workspaceId={activeWorkspaceId}
          connectionStatus={connectionStatus}
          workspaceName={
            workspaces.find((ws) => ws.id === activeWorkspaceId)?.name
          }
          activeAgentCount={
            agentTimeline.filter((a) => a.status === "running").length
          }
          // Live total while a run is going; the saved total otherwise.
          tokens={live.phase !== "idle" && live.tokens !== undefined ? live.tokens : tokens}
          health={health}
        />
      </div>

      {/* Main layout */}
      <div className="flex h-full min-h-0 gap-0 pt-[68px] md:pt-[72px] lg:pt-[76px]">
        {/* Left drawer */}
        <div data-reveal="left" className="hidden min-h-0 shrink-0 md:block md:w-[210px] lg:w-[220px] xl:w-[235px]">
          <div className="glass-panel h-full w-full">
            <LeftDrawer
              workspaces={workspaces}
              activeWorkspaceId={activeWorkspaceId}
              onSelectWorkspace={(id) => {
                setActiveWorkspaceId(id);
                if (typeof window !== "undefined") {
                  localStorage.setItem("agentsphere_active_workspace", id);
                }
              }}
              onNewWorkspace={() => setIsNameModalOpen(true)}
              onDeleteWorkspace={handleDeleteWorkspace}
              entries={workspaceEntries[activeWorkspaceId] ?? []}
              onImportFiles={handleImportFiles}
              onDeploymentClick={handleDeploymentClick}
              onOpenFile={setOpenedFile}
              activeFilters={activeFilters}
              onToggleFilter={handleToggleFilter}
            />
          </div>
        </div>

        {/* Center canvas */}
        <div
          data-reveal="up"
          className="min-w-0 flex-1"
          style={{ order: outputSide === "left" ? 2 : 1 }}
        >
          <CenterCanvas
            agentTimeline={agentTimeline}
            executionPlan={executionPlan}
            isRunning={isRunning}
            connected={connectionStatus === "connected"}
            onAction={sendAction}
            refineTargets={refineTargets}
            live={live}
            onStop={sendCancel}
            onRun={(prompt, rerunTarget) => {
              const files = workspaceEntries[activeWorkspaceId] || [];

              // Extract and format uploaded file content
              let fileContext = files
                .filter((f) => f.content)
                .map((f) => `--- ${f.path || f.name} ---\n${f.content}`)
                .join("\n\n");

              // FIX: guard against an unbounded fileContext blowing past the
              // model's context window as more files accumulate over the
              // workspace's lifetime.
              if (fileContext.length > MAX_FILE_CONTEXT_CHARS) {
                fileContext =
                  fileContext.slice(0, MAX_FILE_CONTEXT_CHARS) +
                  "\n\n[...file context truncated: uploaded files exceeded the size limit for this request...]";
              }

              sendPrompt(
                prompt,
                fileContext,
                rerunTarget ? "modifier" : "creator",
                rerunTarget ?? ""
              );
            }}
          />
        </div>

        {/* Output Viewer (left or right) */}
        <div
          ref={outputWrapRef}
          data-reveal="right"
          className="relative hidden min-h-0 shrink-0 transition-[width] duration-300 ease-in-out lg:block bg-transparent"
          style={{
            order: outputSide === "left" ? 1 : 2,
            width: isOutputOpen
              ? outputWidth === null
                ? "28%"
                : `${outputWidth}px`
              : "0px",
          }}
        >
          {!isOutputOpen && (
            <button
              type="button"
              onClick={() => setIsOutputOpen(true)}
              className={`absolute top-1/2 z-20 hidden -translate-y-1/2 border border-white/40 bg-white/20 px-2 py-3 text-[11px] font-medium text-gray-700 shadow-lg backdrop-blur-md transition hover:bg-white/30 lg:flex ${
                outputSide === "right" ? "right-0 rounded-l-xl" : "left-0 rounded-r-xl"
              }`}
              aria-label="Open output panel"
              title="Open output panel"
            >
              Output
            </button>
          )}

          <div className="flex h-full w-full flex-col gap-4">
            {/* Draggable resize handle */}
            {isOutputOpen && (
              <div
                className={`absolute top-0 z-10 h-full w-2 cursor-col-resize touch-none bg-transparent transition-colors hover:bg-accent/40 focus:bg-accent/40 focus:outline-none ${
                  outputSide === "right" ? "-left-1" : "-right-1"
                }`}
                role="separator"
                aria-label="Resize output panel"
                aria-orientation="vertical"
                aria-valuemin={280}
                aria-valuemax={600}
                aria-valuenow={Math.round(outputWidth ?? 420)}
                aria-valuetext={outputWidth === null ? "Default width" : `${Math.round(outputWidth)} pixels`}
                tabIndex={0}
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  event.preventDefault();
                }}
                onPointerMove={(event) => {
                  if (
                    event.currentTarget.hasPointerCapture(event.pointerId)
                  ) {
                    resizeOutput(event.clientX);
                  }
                }}
                onPointerUp={(event) => {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") resizeOutputBy(outputSide === "right" ? 20 : -20);
                  if (event.key === "ArrowRight") resizeOutputBy(outputSide === "right" ? -20 : 20);
                }}
              />
            )}

            <OutputPanel
              workspaceId={activeWorkspaceId}
              specialistResults={specialistResults}
              finalArtifact={finalArtifact}
              isFinalReady={isFinalReady}
              tokens={tokens}
              latencyMs={latencyMs}
              isOpen={isOutputOpen}
              onToggle={() => setIsOutputOpen(!isOutputOpen)}
              openDeploymentRequest={deploymentRequest}
              previousDrafts={previousDrafts}
              openedFile={openedFile}
              logs={logs}
              pendingApprovalNodes={pendingApprovalNodes}
              onAction={sendAction}
              live={live}
              isRunning={isRunning}
              agentTimeline={agentTimeline}
              health={health}
              side={outputSide}
              onSwapSide={swapOutputSide}
            />
          </div>
        </div>
      </div>
      <NewWorkspaceModal
        open={isNameModalOpen}
        defaultName={`Workspace ${workspaces.length + 1}`}
        onClose={() => setIsNameModalOpen(false)}
        onConfirm={handleCreateWorkspace}
      />
    </main>
  );
}