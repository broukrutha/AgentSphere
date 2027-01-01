"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ChevronDown, FolderOpen, History } from "lucide-react";
import LeftDrawer from "@/components/LeftDrawer";
import SideSheet from "@/components/SideSheet";
import Composer from "@/components/run/Composer";
import type { OutputRequest } from "@/components/OutputPanel";
import { useAgentSocket } from "@/hooks/useAgentSocket";
import { useLlmHealth } from "@/hooks/useLlmHealth";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useStory } from "@/hooks/useStory";
import { baseAgentId } from "@/lib/agents";
import { lastWorkspace, loadDraft, rememberWorkspace, storeDraft, type PromptDraft } from "@/lib/promptDraft";
import { parseFinalArtifact, type ArtifactFile } from "@/lib/inferFilename";
import { omit } from "@/lib/omit";
import { waitingFor } from "@/lib/session";
import type { Decision } from "@/lib/story";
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
import { addEntries, addGenerated, fileContextOf, fileSelection, readFiles } from "@/lib/workspaceFiles";

// An empty workspace needs none of these.
const RunScreen = dynamic(() => import("@/components/run/RunScreen"), { ssr: false });
const OutputPanel = dynamic(() => import("@/components/OutputPanel"), { ssr: false });
const ResultHistory = dynamic(() => import("@/components/ResultHistory"), { ssr: false });
const ConfirmDialog = dynamic(() => import("@/components/ConfirmDialog"), { ssr: false });
const ExportDialog = dynamic(() => import("@/components/ExportDialog"), { ssr: false });
const NewWorkspaceModal = dynamic(() => import("@/components/NewWorkspaceModal"), { ssr: false });

const SIDE_KEY = "agentsphere_output_side";
const MIN_WIDTH = 360;
const maxWidth = () => typeof window === "undefined" ? MIN_WIDTH : Math.max(MIN_WIDTH, window.innerWidth * 0.64);
/** Wide enough to read a result, narrow enough to keep the run beside it. */
const readingWidth = () => Math.round(Math.min(maxWidth(), Math.max(440, window.innerWidth * 0.46)));

/** The run on screen. */
interface CurrentRun {
  key: string;
  /** Focus the run only after submitting the form. */
  fresh: boolean;
}
const reopened = (id: string): CurrentRun => ({ key: `${id}:saved`, fresh: false });

const NO_ENTRIES: WorkspaceEntry[] = [];

export default function WorkspacePage({ initialWorkspaceId }: { initialWorkspaceId?: string }) {
  // "" until the browser knows which workspace to open. The server cannot read
  // localStorage or share a random id with the browser, so both render the
  // same empty state first and the real id arrives after mount.
  const [activeId, setActiveId] = useState(initialWorkspaceId ?? "");
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [entries, setEntries] = useState<Record<string, WorkspaceEntry[]>>({});
  const [imports, setImports] = useState<Record<string, number>>({});
  const [openedFile, setOpenedFile] = useState<WorkspaceEntry | null>(null);

  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Workspace | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [exporting, setExporting] = useState<ArtifactFile[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  // On a phone the details cover the run; anywhere wider they sit beside it.
  const compact = useMediaQuery("(max-width: 900px)");
  const [filesOpen, setFilesOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  /** The details fill the screen, to read a finished result. */
  const [reading, setReading] = useState(false);
  const [request, setRequest] = useState<OutputRequest | null>(null);
  const [side, setSide] = useState<"left" | "right">("right");
  const [width, setWidth] = useState(520);

  const [run, setRun] = useState<CurrentRun>(() => reopened(activeId));
  /** The start screen is up although the workspace has a run. */
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState<PromptDraft>();
  const [restored, setRestored] = useState(false);
  const storageWarning = useRef(false);
  const [review, setReview] = useState(0);

  const openWorkspace = useCallback((id: string, example?: string) => {
    const saved = loadDraft(id);
    rememberWorkspace(id);
    setActiveId(id);
    setRun(reopened(id));
    setDraft(saved ?? (example ? { text: example } : undefined));
    setRestored(!!saved);
    setComposing(!!saved || !!example);
    if (saved && example && saved.text !== example) {
      toast("Kept your draft. Clear it before trying a different example.");
    }
  }, []);

  useEffect(() => {
    const id = initialWorkspaceId ?? lastWorkspace() ?? makeWorkspaceId();
    const example = new URLSearchParams(window.location.search).get("prompt")?.slice(0, 2000);
    openWorkspace(id, example);
    if (example) window.history.replaceState(null, "", window.location.pathname);
    setWidth(readingWidth());
    try {
      if (localStorage.getItem(SIDE_KEY) === "left") setSide("left");
    } catch { /* storage disabled */ }
  }, [initialWorkspaceId, openWorkspace]);

  const { connectionStatus, reconnect, session, logs, sendPrompt, sendAction, sendCancel, stateLoaded } = useAgentSocket(activeId);
  const { timeline, results, artifact, isFinalReady, tokens, isRunning, live } = session;
  const health = useLlmHealth(connectionStatus === "connected");

  const files = entries[activeId] ?? NO_ENTRIES;
  const selection = useMemo(() => fileSelection(files), [files]);
  const attaching = (imports[activeId] ?? 0) > 0;
  // Persist only the prompt and selection intent. On reload, uploads and
  // unchecked generated files need review before the draft can run.
  const localSelection = attaching || files.some((file) =>
    file.generated ? file.excluded : file.content && !file.excluded
  );
  useEffect(() => {
    if (!activeId || !draft) return;
    const saved = storeDraft(activeId, { ...draft, reviewFiles: draft.reviewFiles || localSelection });
    if (!saved && !storageWarning.current) {
      toast("Browser storage is unavailable. Copy your prompt before leaving.", "error");
      storageWarning.current = true;
    }
  }, [activeId, draft, localSelection]);

  const artifactFiles = useMemo(() => parseFinalArtifact(artifact), [artifact]);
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
  const approvalNeeded = waitingFor(timeline).length > 0;
  useEffect(() => {
    const state = approvalNeeded ? "Approval needed · " : isRunning ? "Running · " : "";
    window.document.title = `${state}${workspaceName} · AgentSphere`;
  }, [approvalNeeded, isRunning, workspaceName]);

  // Files a finished run wrote join the workspace's files.
  useEffect(() => {
    if (!stateLoaded || !isFinalReady || artifactFiles.length === 0) return;
    setEntries((all) => ({ ...all, [activeId]: addGenerated(all[activeId] ?? [], artifactFiles) }));
  }, [activeId, stateLoaded, artifactFiles, isFinalReady]);

  const { beats, steps, answer } = useStory(run.key, session);
  const hasRun = timeline.length > 0 || isRunning;
  const activeRun = isRunning || live.phase === "paused" || live.phase === "running";
  const screen = !stateLoaded ? "waiting" : hasRun && (!composing || activeRun) ? "run" : "compose";
  // Another tab may start work while this tab has a draft. Always surface
  // the live run (especially approvals) and leave the unsent text intact.
  useEffect(() => {
    if (stateLoaded && activeRun) setComposing(false);
  }, [stateLoaded, activeRun]);

  // From here on, "loading" no longer means "a first visit".
  useEffect(() => {
    if (stateLoaded) window.document.documentElement.classList.remove("first-visit");
  }, [stateLoaded]);

  const cover = compact || reading;
  const beside = detailsOpen && !cover;
  const room = beside ? { [side === "left" ? "marginLeft" : "marginRight"]: width + 14 } : undefined;

  // The viewport can shrink while a resized details sheet is open.
  useEffect(() => {
    if (compact) return;
    const clamp = () => setWidth((value) => Math.min(value, Math.floor(maxWidth())));
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [compact]);

  const read = useCallback((id?: string) => {
    setReading(false);
    setRequest({ id, activity: !id });
    setDetailsOpen(true);
  }, []);

  // Agents of the finished run that can be refined one at a time (a repeat
  // call shows up as "coder__1"; refining targets the agent itself).
  const refineTargets = useMemo(
    () =>
      isFinalReady && !isRunning
        ? Array.from(new Set(results.map((result) => baseAgentId(result.id))))
        : [],
    [isFinalReady, isRunning, results]
  );

  const selectWorkspace = (id: string) => {
    setFilesOpen(false);
    if (id === activeId) return;
    openWorkspace(id);
    setHistoryOpen(false);
    setExporting(null);
    setOpenedFile(null);
    setDetailsOpen(false);
    // Keeps the address true to what is shown, so a reload opens the same one.
    window.history.replaceState(null, "", `/workspace/${encodeURIComponent(id)}`);
  };

  const createWorkspace = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name); // throws -> the dialog shows the error
    setWorkspaces((known) => [{ id, name, usedAt: 0 }, ...known]);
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

  const start = (prompt: string, target?: string) => {
    if (attaching || selection.overLimit || !stateLoaded || activeRun || draft?.reviewFiles) return;
    if (target && !refineTargets.includes(target)) return;
    const sent = sendPrompt(prompt, fileContextOf(files), target, () => {
      // A busy workspace or a lost socket must never consume this draft.
      storeDraft(activeId);
      setDraft(undefined);
      setRestored(false);
      if (timeline.length > 0 || workspaceName !== UNTITLED) return;
      const name = nameFromPrompt(prompt);
      setWorkspaces((known) => known.map((ws) => (ws.id === activeId ? { ...ws, name } : ws)));
      saveWorkspaceName(activeId, name).catch(() => {
        /* only a convenience: the run itself is unaffected */
      });
    });
    if (!sent) return;
    setDetailsOpen(false);
    setRun({ key: `${activeId}:${Date.now()}`, fresh: true });
    setComposing(false);
  };

  const respond = useCallback(
    (decision: Decision): boolean => {
      if (!sendAction(decision)) return false;
      answer(decision);
      return true;
    },
    [sendAction, answer]
  );

  const compose = (text = "") => {
    if (draft?.text.trim()) setRestored(true);
    else setDraft(text ? { text } : undefined);
    setDetailsOpen(false);
    setComposing(true);
  };

  const importFiles = async (picked: File[]) => {
    setImports((all) => ({ ...all, [activeId]: (all[activeId] ?? 0) + 1 }));
    let added: WorkspaceEntry[];
    try {
      added = await readFiles(picked);
    } catch {
      toast("Could not attach the files. Try again.", "error");
      return;
    } finally {
      setImports((all) => ({ ...all, [activeId]: all[activeId] - 1 }));
    }
    setEntries((all) => ({ ...all, [activeId]: addEntries(all[activeId] ?? [], added) }));
    const skipped = added.filter((entry) => !entry.content || entry.excluded).length;
    if (skipped) toast("Some files were left out. Review the selection in Files.");
  };

  const changeFiles = (update: (now: WorkspaceEntry[]) => WorkspaceEntry[]) => {
    setEntries((all) => ({ ...all, [activeId]: update(all[activeId] ?? []) }));
  };

  const swapSide = () => {
    const next = side === "right" ? "left" : "right";
    try { localStorage.setItem(SIDE_KEY, next); } catch { /* storage disabled */ }
    setSide(next);
  };
  const resize = (to: number) => setWidth(Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, to))));
  const onDrag = (event: PointerEvent<HTMLElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    resize(side === "right" ? window.innerWidth - 14 - event.clientX : event.clientX - 14);
  };

  const exportable = isFinalReady && artifactFiles.length > 0 ? () => setExporting(artifactFiles) : undefined;

  const workspacePicker = (
    <button type="button" className="head-workspace" onClick={() => setFilesOpen(true)}
      aria-haspopup="dialog" title={`${workspaceName} · Workspaces and files`}>
      <FolderOpen size={17} className="shrink-0" aria-hidden />
      <span className="truncate">
        {workspaceName === UNTITLED ? <>Untitled<span className="workspace-suffix"> workspace</span></> : workspaceName}
      </span>
      <ChevronDown size={14} className="shrink-0" aria-hidden />
    </button>
  );
  const history = hasRun && (
    <button type="button" className="history-button" aria-label="Result history" title="Result history"
      aria-haspopup="dialog" onClick={() => setHistoryOpen(true)}>
      <History size={17} aria-hidden />
      <span>History</span>
    </button>
  );

  return (
    <>
      <div className="workspace" style={room}>
        {screen === "run" ? (
          <RunScreen
            key={run.key}
            workspacePicker={workspacePicker}
            history={history}
            review={review}
            connection={connectionStatus}
            onReconnect={reconnect}
            fresh={run.fresh}
            beats={beats}
            steps={steps}
            prompt={session.prompt}
            tasks={session.tasks}
            live={live}
            results={results}
            artifact={artifact}
            files={artifactFiles}
            tokens={tokens}
            isRunning={isRunning}
            onAnswer={respond}
            onStop={sendCancel}
            onExport={exportable}
            hasDraft={!!draft?.text.trim()}
            onNext={() => compose()}
            onRetry={() => sendAction("retry")}
            onEdit={() => compose(session.prompt)}
            detailsOpen={beside}
            onRead={read}
            onCloseDetails={() => setDetailsOpen(false)}
            onOpen={() => {
              setReading(true);
              setRequest({});
              setDetailsOpen(true);
            }}
          />
        ) : (
          <Composer
            key={`prompt:${activeId}`}
            workspacePicker={workspacePicker}
            history={history}
            waiting={screen === "waiting"}
            onRun={start}
            refineTargets={refineTargets}
            draft={draft}
            restored={restored}
            onDraft={(next) => {
              setDraft(next);
              setRestored(false);
            }}
            connection={connectionStatus}
            onReconnect={reconnect}
            health={health}
            fileCount={files.length}
            selectedCount={selection.count}
            overLimit={selection.overLimit}
            attaching={attaching}
            onAttach={(picked) => void importFiles(picked)}
            onShowFiles={() => setFilesOpen(true)}
            onBack={composing && hasRun ? () => setComposing(false) : undefined}
          />
        )}
        {/* Only seen when loading is slow: it fades in after a moment. */}
        {screen === "waiting" && (
          <p className="late-notice fixed inset-x-0 bottom-10 z-[3] text-center text-[15px] font-semibold" role="status">
            Loading the workspace…
          </p>
        )}
      </div>

      <SideSheet open={filesOpen} onClose={() => setFilesOpen(false)} side="left" label="Workspaces and files" width={340}>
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
          selection={selection}
          onToggleFile={(id) => changeFiles((now) => now.map((file) =>
            file.id === id ? { ...file, excluded: !file.excluded } : file))}
          onRemoveFile={(id) => {
            changeFiles((now) => now.filter((file) => file.id !== id));
            if (openedFile?.id === id) setOpenedFile(null);
          }}
          onImportFiles={(picked) => void importFiles(picked)}
          onOpenFile={(entry) => {
            // A new object, so opening the same file twice shows it twice.
            setRequest(null);
            setOpenedFile({ ...entry });
            setFilesOpen(false);
            setReading(false);
            setDetailsOpen(true);
          }}
          onExport={exportable}
          onClose={() => setFilesOpen(false)}
        />
      </SideSheet>

      {/* The key gives a sheet that changes side or kind a clean entrance. */}
      <SideSheet key={cover ? "cover" : side} open={detailsOpen} onClose={() => setDetailsOpen(false)} side={cover ? "right" : side} beside={!cover} label="Details" width={cover ? 1280 : width}>
        {!cover && (
          <div
            role="separator"
            aria-label="Resize the details"
            aria-orientation="vertical"
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={Math.max(width, Math.floor(maxWidth()))}
            aria-valuenow={width}
            tabIndex={0}
            title="Drag to resize, double-click to reset"
            className="grip group"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              event.preventDefault();
            }}
            onPointerMove={onDrag}
            onDoubleClick={() => setWidth(readingWidth())}
            onKeyDown={(event) => {
              const step = event.key === "ArrowLeft" ? 24 : event.key === "ArrowRight" ? -24 : 0;
              if (!step) return;
              event.preventDefault();
              resize(width + (side === "right" ? step : -step));
            }}
          >
            <span className="h-10 w-1 rounded-full bg-line-strong transition-colors group-hover:bg-accent group-active:bg-accent" aria-hidden />
          </div>
        )}
        <OutputPanel
          key={activeId}
          specialistResults={results}
          finalArtifact={artifact}
          artifactFiles={artifactFiles}
          tokens={tokens}
          latencyMs={session.latencyMs}
          previousDrafts={session.drafts}
          openedFile={openedFile}
          request={request}
          logs={logs}
          live={live}
          isRunning={isRunning}
          agentTimeline={timeline}
          executionPlan={session.plan}
          onReview={() => {
            setDetailsOpen(false);
            setReview((value) => value + 1);
          }}
          health={health}
          side={cover ? undefined : side}
          onExport={() => setExporting(artifactFiles)}
          onSwapSide={swapSide}
          onClose={() => setDetailsOpen(false)}
        />
      </SideSheet>

      <SideSheet key={`history:${activeId}`} open={historyOpen} onClose={() => setHistoryOpen(false)} side="right" label="Result history" width={580}>
        <ResultHistory
          workspaceId={activeId}
          workspaceName={workspaceName}
          current={stateLoaded && isFinalReady ? artifactFiles : null}
          onClose={() => setHistoryOpen(false)}
          onExport={setExporting}
          onCopy={(id, name) => {
            setWorkspaces((known) => [{ id, name, usedAt: Date.now() }, ...known]);
            selectWorkspace(id);
            toast("Opened a copy in a new workspace.", "success");
          }}
        />
      </SideSheet>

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
      <ExportDialog s3Enabled={health?.s3Enabled} open={!!exporting} onClose={() => setExporting(null)} workspaceId={activeId} files={exporting ?? []} />
    </>
  );
}
