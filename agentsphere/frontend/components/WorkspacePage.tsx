"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { FileOutput, FolderOpen, Workflow } from "lucide-react";
import CenterCanvas from "@/components/CenterCanvas";
import LeftDrawer from "@/components/LeftDrawer";
import OutputPanel from "@/components/OutputPanel";
import TopNav from "@/components/TopNav";
import { useAgentSocket } from "@/hooks/useAgentSocket";
import { useLlmHealth } from "@/hooks/useLlmHealth";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { baseAgentId } from "@/lib/agents";
import { ACTIVE_KEY } from "@/lib/headScript";
import { parseFinalArtifact } from "@/lib/inferFilename";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import { omit } from "@/lib/omit";
import { toast } from "@/lib/toast";
import type { Workspace, WorkspaceEntry } from "@/lib/types";
import {
  UNTITLED,
  deleteWorkspace,
  fetchWorkspaceName,
  listWorkspaces,
  makeWorkspaceId,
  mergeRecent,
  nameFromPrompt,
  saveWorkspaceName,
} from "@/lib/workspaceApi";
import { addEntries, addGenerated, fileContextOf, readFiles } from "@/lib/workspaceFiles";

const ConfirmDialog = dynamic(() => import("@/components/ConfirmDialog"), { ssr: false });
const ExportDialog = dynamic(() => import("@/components/ExportDialog"), { ssr: false });
const NewWorkspaceModal = dynamic(() => import("@/components/NewWorkspaceModal"), { ssr: false });

const SIDE_KEY = "agentsphere_output_side";
const MIN_OUTPUT = 320;
const maxOutput = () => Math.min(760, window.innerWidth * 0.55);

type Pane = "graph" | "output" | "files";

const PANES = [
  { id: "graph", label: "Graph", Icon: Workflow },
  { id: "output", label: "Output", Icon: FileOutput },
  { id: "files", label: "Files", Icon: FolderOpen },
] as const;

const NO_ENTRIES: WorkspaceEntry[] = [];

export default function WorkspacePage({ initialWorkspaceId }: { initialWorkspaceId?: string }) {
  // "" until the browser knows which workspace to open. The server cannot read
  // localStorage or share a random id with the browser, so both render the
  // same empty state first and the real id arrives after mount.
  const [activeId, setActiveId] = useState(initialWorkspaceId ?? "");
  // The canvas starts over when the workspace changes, but not when the first
  // one gets its id: its welcome is already on screen by then.
  const [firstId, setFirstId] = useState(activeId);
  const canvasKey = activeId === firstId ? "first" : activeId;
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [entries, setEntries] = useState<Record<string, WorkspaceEntry[]>>({});
  const [openedFile, setOpenedFile] = useState<WorkspaceEntry | null>(null);

  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Workspace | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Below lg there is room for one pane at a time; a tab bar switches them.
  const compact = useMediaQuery("(max-width: 1023px)");
  const [pane, setPane] = useState<Pane>("graph");
  const [outputOpen, setOutputOpen] = useState(true);
  const [outputSide, setOutputSide] = useState<"left" | "right">("right");
  const [outputWidth, setOutputWidth] = useState<number | null>(null);
  const outputRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = initialWorkspaceId ?? localStorage.getItem(ACTIVE_KEY) ?? makeWorkspaceId();
    localStorage.setItem(ACTIVE_KEY, id);
    setActiveId(id);
    setFirstId(id);
    const side = localStorage.getItem(SIDE_KEY);
    if (side === "left" || side === "right") setOutputSide(side);
  }, [initialWorkspaceId]);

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
    stateLoaded,
  } = useAgentSocket(activeId);
  const health = useLlmHealth(connectionStatus === "connected");

  const files = entries[activeId] ?? NO_ENTRIES;
  const artifactFiles = useMemo(() => parseFinalArtifact(finalArtifact), [finalArtifact]);
  const active = workspaces.find((ws) => ws.id === activeId);
  const workspaceName = active?.name ?? UNTITLED;

  // Saved workspaces for the sidebar. A workspace is saved by its first run,
  // so the list is read again when a run ends.
  useEffect(() => {
    if (!activeId || isRunning) return;
    const controller = new AbortController();
    // The open workspace is listed at once, and stays if the backend is down.
    setWorkspaces((known) => mergeRecent(known, [], activeId));
    listWorkspaces(controller.signal)
      .then((saved) => setWorkspaces((known) => mergeRecent(known, saved, activeId)))
      .catch(() => {
        /* the connection status already says so */
      });
    return () => controller.abort();
  }, [activeId, isRunning]);

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    void fetchWorkspaceName(activeId).then((name) => {
      if (cancelled || !name) return;
      setWorkspaces((known) => known.map((ws) => (ws.id === activeId ? { ...ws, name } : ws)));
    });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  // The browser tab says when a run needs you, since runs take minutes.
  const approvalNeeded = pendingApprovalNodes.length > 0;
  useEffect(() => {
    const state = approvalNeeded ? "Approval needed · " : isRunning ? "Running · " : "";
    window.document.title = `${state}${workspaceName} · AgentSphere`;
  }, [approvalNeeded, isRunning, workspaceName]);

  // Files a finished run wrote join the workspace's files.
  useEffect(() => {
    if (!activeId || !isFinalReady || artifactFiles.length === 0) return;
    setEntries((all) => ({ ...all, [activeId]: addGenerated(all[activeId] ?? [], artifactFiles) }));
  }, [activeId, artifactFiles, isFinalReady]);

  // Marks the Output tab until the finished result has been looked at.
  const outputVisible = compact ? pane === "output" : outputOpen;
  const [unseen, setUnseen] = useState(false);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (outputVisible || isRunning) setUnseen(false);
    else if (wasRunning.current && isFinalReady) setUnseen(true);
    wasRunning.current = isRunning;
  }, [isRunning, isFinalReady, outputVisible]);

  const showOutput = useCallback(() => {
    setPane("output");
    setOutputOpen(true);
  }, []);

  // Agents of the finished run that can be refined one at a time (a repeat
  // call shows up as "coder__1"; refining targets the agent itself).
  const refineTargets = useMemo(
    () =>
      isFinalReady && !isRunning
        ? Array.from(new Set(specialistResults.map((result) => baseAgentId(result.id))))
        : [],
    [isFinalReady, isRunning, specialistResults]
  );

  const selectWorkspace = (id: string) => {
    if (id === activeId) return;
    setActiveId(id);
    setOpenedFile(null);
    setPane("graph");
    localStorage.setItem(ACTIVE_KEY, id);
    // Keeps the address true to what is shown, so a reload opens the same one.
    window.history.replaceState(null, "", `/workspace/${encodeURIComponent(id)}`);
  };

  const createWorkspace = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name); // throws -> the dialog shows the error
    setWorkspaces((known) => [{ id, name, createdAt: Date.now() }, ...known]);
    selectWorkspace(id);
  };

  const removeWorkspace = async () => {
    if (!deleting) return;
    await deleteWorkspace(deleting.id); // throws -> the dialog shows the error
    const remaining = workspaces.filter((ws) => ws.id !== deleting.id);
    setWorkspaces(remaining);
    setEntries((all) => omit(all, deleting.id));
    if (deleting.id === activeId) selectWorkspace(remaining[0]?.id ?? makeWorkspaceId());
    toast(`Deleted “${deleting.name}”`, "success");
  };

  const run = (prompt: string, rerunTarget?: string) => {
    sendPrompt(prompt, fileContextOf(files), rerunTarget ? "modifier" : "creator", rerunTarget ?? "");
    // The first prompt names an unnamed workspace, so a list of them can be told apart.
    if (agentTimeline.length > 0 || workspaceName !== UNTITLED) return;
    const name = nameFromPrompt(prompt);
    setWorkspaces((known) => known.map((ws) => (ws.id === activeId ? { ...ws, name } : ws)));
    saveWorkspaceName(activeId, name).catch(() => {
      /* only a convenience: the run itself is unaffected */
    });
  };

  const importFiles = async (picked: File[]) => {
    const added = await readFiles(picked);
    setEntries((all) => ({ ...all, [activeId]: addEntries(all[activeId] ?? [], added) }));
    const unread = added.filter((entry) => entry.content === undefined).length;
    if (unread > 0) {
      toast(`${unread} of ${added.length} files ${unread === 1 ? "is" : "are"} not text, so agents cannot read ${unread === 1 ? "it" : "them"}.`);
    }
  };

  const swapSide = () => {
    const next = outputSide === "right" ? "left" : "right";
    localStorage.setItem(SIDE_KEY, next);
    setOutputSide(next);
  };

  const setWidth = (width: number) => setOutputWidth(Math.min(maxOutput(), Math.max(MIN_OUTPUT, width)));
  const onDrag = (event: PointerEvent<HTMLDivElement>) => {
    const rect = outputRef.current?.getBoundingClientRect();
    if (!rect || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setWidth(outputSide === "right" ? rect.right - event.clientX : event.clientX - rect.left);
  };
  const widen = (by: number) => setWidth((outputRef.current?.offsetWidth ?? MIN_OUTPUT) + by);

  // The panel slides in from its own edge when it opens or changes side.
  const mounted = useRef(false);
  useGSAP(
    () => {
      if (!mounted.current) {
        mounted.current = true;
        return;
      }
      if (!outputOpen) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from(outputRef.current, {
          x: outputSide === "right" ? 40 : -40,
          opacity: 0,
          duration: 0.4,
          ease: EASE.out,
          clearProps: "transform,opacity",
        });
      });
    },
    { dependencies: [outputOpen, outputSide] }
  );

  // A pane that is not showing is also out of reach for keyboards and screen
  // readers. (React 18 has no typed `inert` prop.)
  const paneProps = (id: Pane) => ({
    ...(compact && pane !== id ? ({ inert: "" } as Record<string, string>) : {}),
    className: `max-lg:absolute max-lg:inset-0 ${pane === id ? "" : "max-lg:invisible max-lg:opacity-0"}`,
  });
  const graph = paneProps("graph");
  const output = paneProps("output");
  const drawer = paneProps("files");

  return (
    <main className="app-canvas flex h-dvh flex-col gap-2.5 overflow-hidden p-2.5 pb-[max(10px,env(safe-area-inset-bottom))] sm:gap-3 sm:p-3 lg:p-4">
      <h1 className="sr-only">{workspaceName}</h1>
      <div data-reveal="down" className="relative z-30 shrink-0">
        <TopNav
          connectionStatus={connectionStatus}
          workspaceName={workspaceName}
          activeAgentCount={agentTimeline.filter((agent) => agent.status === "running").length}
          // Live total while a run is going; the saved total otherwise.
          tokens={live.phase !== "idle" && live.tokens !== undefined ? live.tokens : tokens}
          health={health}
        />
      </div>

      <div className="relative flex min-h-0 flex-1 gap-3">
        <div {...drawer} data-reveal="left" className={`${drawer.className} min-h-0 shrink-0 lg:w-[232px]`}>
          <LeftDrawer
            workspaces={workspaces}
            activeWorkspaceId={activeId}
            onSelectWorkspace={selectWorkspace}
            onNewWorkspace={() => setCreating(true)}
            onDeleteWorkspace={(ws) => {
              setDeleting(ws);
              setConfirmOpen(true);
            }}
            entries={files}
            onImportFiles={(picked) => void importFiles(picked)}
            onOpenFile={(entry) => {
              // A new object, so opening the same file twice shows it twice.
              setOpenedFile({ ...entry });
              showOutput();
            }}
            onExport={isFinalReady && artifactFiles.length > 0 ? () => setExporting(true) : undefined}
          />
        </div>

        <div
          {...graph}
          data-reveal="up"
          className={`${graph.className} min-w-0 flex-1 ${outputSide === "left" ? "lg:order-3" : "lg:order-2"}`}
        >
          <CenterCanvas
            key={canvasKey}
            agentTimeline={agentTimeline}
            executionPlan={executionPlan}
            isRunning={isRunning}
            connected={connectionStatus === "connected"}
            ready={stateLoaded}
            onAction={sendAction}
            refineTargets={refineTargets}
            live={live}
            onStop={sendCancel}
            onShowResult={outputVisible ? undefined : showOutput}
            onRun={run}
          />
          {!outputOpen && (
            <button
              type="button"
              onClick={() => setOutputOpen(true)}
              className={`floating absolute top-1/2 z-20 hidden -translate-y-1/2 items-center gap-1.5 px-2 py-3 text-xs font-medium text-ink-soft transition-colors [writing-mode:vertical-rl] hover:text-ink lg:flex ${
                outputSide === "right" ? "right-0" : "left-0"
              }`}
            >
              Output
              {unseen && <span className="h-2 w-2 rounded-full bg-accent" role="status" aria-label="New result" />}
            </button>
          )}
        </div>

        <div
          {...output}
          ref={outputRef}
          data-reveal="right"
          style={compact ? undefined : { width: outputWidth ?? "clamp(340px, 32vw, 520px)" }}
          className={`${output.className} min-h-0 shrink-0 lg:relative ${outputSide === "left" ? "lg:order-2" : "lg:order-3"} ${
            outputOpen ? "" : "lg:hidden"
          }`}
        >
          <div
            role="separator"
            aria-label="Resize output panel"
            aria-orientation="vertical"
            aria-valuemin={MIN_OUTPUT}
            aria-valuemax={760}
            aria-valuenow={Math.round(outputWidth ?? 420)}
            tabIndex={0}
            title="Drag to resize, double-click to reset"
            className={`group absolute top-0 z-10 hidden h-full w-3 cursor-col-resize touch-none items-center justify-center rounded lg:flex ${
              outputSide === "right" ? "-left-3" : "-right-3"
            }`}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              event.preventDefault();
            }}
            onPointerMove={onDrag}
            onDoubleClick={() => setOutputWidth(null)}
            onKeyDown={(event) => {
              const step = event.key === "ArrowLeft" ? 24 : event.key === "ArrowRight" ? -24 : 0;
              if (!step) return;
              event.preventDefault();
              widen(outputSide === "right" ? step : -step);
            }}
          >
            <span className="h-10 w-1 rounded-full bg-line-strong transition-colors group-hover:bg-accent group-active:bg-accent" aria-hidden />
          </div>
          <OutputPanel
            key={activeId}
            specialistResults={specialistResults}
            finalArtifact={finalArtifact}
            artifactFiles={artifactFiles}
            tokens={tokens}
            latencyMs={latencyMs}
            previousDrafts={previousDrafts}
            openedFile={openedFile}
            logs={logs}
            live={live}
            isRunning={isRunning}
            agentTimeline={agentTimeline}
            health={health}
            side={outputSide}
            onExport={() => setExporting(true)}
            onSwapSide={swapSide}
            onClose={() => setOutputOpen(false)}
          />
        </div>
      </div>

      <nav aria-label="Workspace view" className="panel grid shrink-0 grid-cols-3 gap-1 p-1 lg:hidden">
        {PANES.map(({ id, label, Icon }) => {
          const current = pane === id;
          const notice =
            id === "graph" ? approvalNeeded && "Approval needed" : id === "output" ? unseen && "New result" : false;
          return (
            <button
              key={id}
              type="button"
              aria-current={current ? "true" : undefined}
              onClick={() => setPane(id)}
              className={`relative flex h-11 items-center justify-center gap-2 rounded-[10px] text-[13px] font-medium transition-colors ${
                current ? "bg-accent-soft text-accent-fg" : "text-ink-muted"
              }`}
            >
              <Icon size={16} aria-hidden />
              {label}
              {!current && notice && (
                <span
                  role="status"
                  aria-label={notice}
                  className={`h-2 w-2 rounded-full ${id === "graph" ? "bg-status-pending" : "bg-accent"}`}
                />
              )}
            </button>
          );
        })}
      </nav>

      <NewWorkspaceModal
        open={creating}
        defaultName={`Workspace ${workspaces.length + 1}`}
        onClose={() => setCreating(false)}
        onConfirm={createWorkspace}
      />
      <ConfirmDialog
        open={confirmOpen}
        title="Delete workspace?"
        description={
          <>
            “{deleting?.name}”, its runs and its saved results will be deleted. This cannot be undone.
          </>
        }
        confirmLabel="Delete workspace"
        onClose={() => setConfirmOpen(false)}
        onConfirm={removeWorkspace}
      />
      <ExportDialog open={exporting} onClose={() => setExporting(false)} workspaceId={activeId} files={artifactFiles} />
    </main>
  );
}
