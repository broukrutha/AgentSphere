"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { DURATION, EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
// Async-light build: same highlighting, but each language grammar is fetched
// only when a file needs it instead of shipping all ~300 in the first load.
import { PrismAsyncLight as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";
import PreviewPane, { type PreviewFile } from "./PreviewPane";
import LiveView from "./LiveView";
import Markdown from "./Markdown";
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileOutput,
  PanelLeftClose,
  PanelRightClose,
  Radio,
  Wrench,
} from "lucide-react";
import type {
  AgentTimelineNode,
  ConnectionStatus,
  LogEntry,
  SpecialistResult,
  WorkspaceEntry,
} from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import { formatDuration, initialLiveRun, linkCitations, type LiveRun, type SourceRef } from "@/lib/liveRun";
import { inferFilename, stripCodeFence, parseFinalArtifact } from "@/lib/inferFilename";
import type { PendingToolInfo } from "./AgentGraphNode";
import EventTerminal from "./EventTerminal";

interface OutputPanelProps {
  specialistResults: SpecialistResult[];
  finalArtifact: string;
  isFinalReady: boolean;
  tokens: number | null;
  latencyMs: number | null;
  isOpen: boolean;
  side?: "left" | "right";
  onSwapSide?: () => void;
  onToggle: () => void;
  logs?: LogEntry[];
  pendingApprovalNodes?: string[];
  pendingToolApprovals?: Record<string, PendingToolInfo>;
  onAction?: (action: "approve" | "deny") => void | boolean;
  workspaceId: string;
  openDeploymentRequest?: number;
  previousDrafts?: string[];
  openedFile?: WorkspaceEntry | null;
  live?: LiveRun;
  isRunning?: boolean;
  agentTimeline?: AgentTimelineNode[];
  health?: LlmHealth | null;
  connectionStatus?: ConnectionStatus;
}

const FINAL_TAB_ID = "__final__";
const LIVE_TAB_ID = "__live__";
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

function shortHash(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

async function parseExportError(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw) return `Export failed (HTTP ${response.status})`;
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; message?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail;
    if (Array.isArray(parsed.detail)) {
      const msgs = parsed.detail
        .map((item) =>
          item && typeof item === "object" && "msg" in item && typeof item.msg === "string"
            ? item.msg
            : ""
        )
        .filter(Boolean);
      if (msgs.length) return msgs.join("; ");
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message;
  } catch {
    // Raw text fallback below.
  }
  return raw;
}

export default function OutputPanel({
  specialistResults,
  finalArtifact,
  isFinalReady,
  tokens,
  latencyMs,
  isOpen,
  side = "right",
  onSwapSide,
  onToggle,
  logs = [],
  pendingApprovalNodes = [],
  pendingToolApprovals,
  onAction,
  workspaceId,
  openDeploymentRequest = 0,
  previousDrafts = [],
  openedFile = null,
  live = initialLiveRun,
  isRunning = false,
  agentTimeline = [],
  health = null,
  connectionStatus = "disconnected",
}: OutputPanelProps) {
  const [copiedState, setCopiedState] = useState<"idle" | "copied" | "error">("idle");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [destination, setDestination] = useState("staging");
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [deploying, setDeploying] = useState(false);
  const [deployMessage, setDeployMessage] = useState("");
  const [deployIsError, setDeployIsError] = useState(false);
  const [viewMode, setViewMode] = useState<"code" | "preview">("code");
  const [actionPending, setActionPending] = useState(false);
  const [portalReady, setPortalReady] = useState(false);

  const uid = useId();
  const deployTitleId = `${uid}-deploy-title`;
  const outputPanelId = `${uid}-output-tabpanel`;
  const prevDeployReqRef = useRef(openDeploymentRequest);
  const deployReturnFocusRef = useRef<HTMLElement | null>(null);
  const deployCloseBtnRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const artifactFiles = useMemo(() => parseFinalArtifact(finalArtifact), [finalArtifact]);

  useEffect(() => {
    setPortalReady(true);
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const approvalKey = pendingApprovalNodes.join(",");
  useEffect(() => {
    setActionPending(false);
  }, [approvalKey]);

  const openDeploy = () => {
    if (artifactFiles.length === 0) return;
    deployReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectedFiles(artifactFiles.map((file) => file.path));
    setDeployMessage("");
    setDeployIsError(false);
    setDeployOpen(true);
  };

  const closeDeploy = () => {
    if (deploying) return;
    const prev = deployReturnFocusRef.current;
    setDeployOpen(false);
    window.requestAnimationFrame(() => {
      prev?.focus();
    });
  };

  // Only open when openDeploymentRequest actually increments — never reopen spontaneously
  // when artifactFiles changes while the counter is unchanged.
  useEffect(() => {
    if (openDeploymentRequest > prevDeployReqRef.current) {
      prevDeployReqRef.current = openDeploymentRequest;
      if (artifactFiles.length > 0) {
        deployReturnFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setSelectedFiles(artifactFiles.map((file) => file.path));
        setDeployMessage("");
        setDeployIsError(false);
        setDeployOpen(true);
      }
    } else if (openDeploymentRequest < prevDeployReqRef.current) {
      prevDeployReqRef.current = openDeploymentRequest;
    }
  }, [openDeploymentRequest, artifactFiles]);

  // Modal focus entry, Escape handler, and basic Tab focus trap.
  useEffect(() => {
    if (!deployOpen) return;
    const raf = window.requestAnimationFrame(() => {
      deployCloseBtnRef.current?.focus();
    });
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!deploying) {
          event.preventDefault();
          const prev = deployReturnFocusRef.current;
          setDeployOpen(false);
          window.requestAnimationFrame(() => prev?.focus());
        }
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [deployOpen, deploying]);

  const handleDeploy = async () => {
    const files = artifactFiles.filter((file) => selectedFiles.includes(file.path));
    if (!files.length) return;
    setDeploying(true);
    setDeployMessage("");
    setDeployIsError(false);
    try {
      const response = await fetch(`${API_BASE_URL}/deploy/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: workspaceId, destination, files }),
      });
      if (!response.ok) {
        throw new Error(await parseExportError(response));
      }
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const result = (await response.json()) as { key?: string };
        setDeployIsError(false);
        setDeployMessage(`Uploaded to S3: ${result.key ?? destination}`);
      } else {
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `agentsphere-${destination}.zip`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDeployIsError(false);
        setDeployMessage("Package downloaded.");
      }
    } catch (error) {
      setDeployIsError(true);
      setDeployMessage(error instanceof Error ? error.message : "Export failed.");
    } finally {
      setDeploying(false);
    }
  };

  const tabs = useMemo(() => {
    const specialistTabs = specialistResults.map((r) => {
      const inferred = inferFilename(r.label, r.output);
      return {
        id: r.id,
        label: r.filename ?? inferred.filename,
        content: r.output,
        language: inferred.language,
        isCode: inferred.isCode,
        isFilePath: false,
      };
    });
    const draftSeen = new Map<string, number>();
    const draftTabs = previousDrafts.map((draft, i) => {
      const hash = shortHash(draft);
      const count = (draftSeen.get(hash) ?? 0) + 1;
      draftSeen.set(hash, count);
      return {
        id: count === 1 ? `draft-${hash}` : `draft-${hash}-${count}`,
        label: `Previous Draft ${i + 1}`,
        content: draft,
        language: "markdown",
        isCode: false,
        isFilePath: false,
      };
    });
    const finalInferred = inferFilename("final result", finalArtifact);
    const workspaceTab = openedFile
      ? (() => {
          const inferred = inferFilename(openedFile.path, openedFile.content ?? "");
          return {
            id: `workspace-${openedFile.path}`,
            label: openedFile.path,
            content: openedFile.content ?? "",
            language: inferred.language,
            isCode: inferred.isCode,
            isFilePath: true,
          };
        })()
      : null;
    return [
      ...specialistTabs,
      ...draftTabs,
      {
        id: FINAL_TAB_ID,
        label: "Final Result",
        content: finalArtifact,
        language: finalInferred.language,
        isCode: false,
        isFilePath: false,
      },
      ...(workspaceTab ? [workspaceTab] : []),
    ];
  }, [specialistResults, finalArtifact, previousDrafts, openedFile]);

  const [activeTabId, setActiveTabId] = useState<string>(FINAL_TAB_ID);

  // Reset active tab and export modal cleanly when switching workspaces.
  useEffect(() => {
    setActiveTabId(FINAL_TAB_ID);
    setDeployOpen(false);
    setDeployMessage("");
    setDeployIsError(false);
  }, [workspaceId]);

  useEffect(() => {
    if (openedFile) setActiveTabId(`workspace-${openedFile.path}`);
  }, [openedFile]);

  // If the previously selected tab no longer exists in this workspace, fall back.
  useEffect(() => {
    if (activeTabId !== LIVE_TAB_ID && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(FINAL_TAB_ID);
    }
  }, [activeTabId, tabs]);

  const isLiveTab = activeTabId === LIVE_TAB_ID;
  const activeTab = isLiveTab ? undefined : tabs.find((t) => t.id === activeTabId) ?? tabs[tabs.length - 1];

  // Jump to Live when a run starts, and to the result when it finishes
  // (only if the reader is still on Live, so a picked tab is left alone).
  const prevPhase = useRef(live.phase);
  useEffect(() => {
    const previous = prevPhase.current;
    prevPhase.current = live.phase;
    if (live.phase === previous) return;
    if (live.phase === "running" && previous !== "paused") setActiveTabId(LIVE_TAB_ID);
    if (live.phase === "completed") setActiveTabId((tab) => (tab === LIVE_TAB_ID ? FINAL_TAB_ID : tab));
  }, [live.phase]);

  // Sources found by research, for turning [n] markers into links.
  const sourcesFor = (id: string | undefined): SourceRef[] => {
    if (!id) return [];
    const own = live.nodes[id]?.sources;
    if (own?.length) return own;
    if (id === FINAL_TAB_ID) {
      const seenUrls = new Set<string>();
      const merged: SourceRef[] = [];
      for (const node of Object.values(live.nodes)) {
        for (const source of node.sources) {
          if (!seenUrls.has(source.url)) {
            seenUrls.add(source.url);
            merged.push(source);
          }
        }
      }
      return merged;
    }
    return [];
  };

  const liveResults = useMemo(() => {
    const out: Record<string, string> = Object.fromEntries(specialistResults.map((r) => [r.id, r.output]));
    if (finalArtifact) out.merger = finalArtifact;
    return out;
  }, [specialistResults, finalArtifact]);

  const rawContent = activeTab?.content ?? "";
  let renderedContent = rawContent;
  if (activeTabId !== FINAL_TAB_ID && !activeTab?.isCode) {
    if (renderedContent.trim().startsWith("<") && !renderedContent.includes("```")) {
      renderedContent = "```html\n" + renderedContent + "\n```";
    }
  }

  const hasArtifact = !isLiveTab && rawContent.trim().length > 0;
  const showHitl = pendingApprovalNodes.length > 0;

  // Files handed to the Preview pane.
  const previewFiles: PreviewFile[] = useMemo(() => {
    if (!activeTab) return [];
    if (activeTab.id === FINAL_TAB_ID) {
      if (artifactFiles.length === 0) {
        return [{ path: "final.md", content: finalArtifact, language: "markdown" }];
      }
      return artifactFiles.map((f) => ({
        path: f.path,
        content: f.content,
        language: f.language,
      }));
    }
    return [
      {
        path: activeTab.label,
        content: stripCodeFence(renderedContent),
        language: activeTab.language,
      },
    ];
  }, [activeTab, artifactFiles, renderedContent, finalArtifact]);

  // Motion: crossfade viewer, slide approval banner, pop export dialog.
  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hitlRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useGSAP(
    () => {
      if (!contentRef.current) return;
      if (typeof window === "undefined" || !window.matchMedia(MOTION_OK).matches) return;
      gsap.fromTo(
        contentRef.current,
        { opacity: 0, y: 6 },
        { opacity: 1, y: 0, duration: DURATION.fast + 0.1, ease: EASE.soft, clearProps: "transform,opacity" }
      );
    },
    { dependencies: [activeTabId, viewMode], scope: panelRef }
  );

  useGSAP(
    () => {
      if (!showHitl || !hitlRef.current) return;
      if (typeof window === "undefined" || !window.matchMedia(MOTION_OK).matches) return;
      gsap.fromTo(
        hitlRef.current,
        { opacity: 0, y: -12 },
        { opacity: 1, y: 0, duration: DURATION.base, ease: EASE.out, clearProps: "transform,opacity" }
      );
    },
    { dependencies: [showHitl], scope: panelRef }
  );

  useGSAP(
    () => {
      if (!deployOpen || !dialogRef.current) return;
      if (typeof window === "undefined" || !window.matchMedia(MOTION_OK).matches) return;
      gsap.fromTo(
        dialogRef.current,
        { opacity: 0, y: 12, scale: 0.96 },
        { opacity: 1, y: 0, scale: 1, duration: DURATION.base, ease: EASE.out, clearProps: "transform,opacity" }
      );
    },
    { dependencies: [deployOpen], scope: panelRef }
  );

  const handleCopy = async () => {
    if (!hasArtifact) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(rawContent);
      setCopiedState("copied");
    } catch {
      setCopiedState("error");
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedState("idle");
      copyTimerRef.current = null;
    }, 1800);
  };

  const handleHitlAction = (action: "approve" | "deny") => {
    if (!onAction || actionPending) return;
    setActionPending(true);
    const result = onAction(action);
    if (result === false) setActionPending(false);
  };

  const allTabIds = [LIVE_TAB_ID, ...tabs.map((t) => t.id)];
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = allTabIds.length;
    if (count === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % count;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + count) % count;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = count - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    setActiveTabId(allTabIds[nextIndex]);
    tabRefs.current[nextIndex]?.focus();
  };

  const pendingLabel = pendingApprovalNodes.map((name) => name.replace(/_/g, " ")).join(", ");
  const pendingTools = pendingApprovalNodes
    .map((nodeId) => ({ nodeId, tool: pendingToolApprovals?.[nodeId] }))
    .filter((entry): entry is { nodeId: string; tool: PendingToolInfo } => Boolean(entry.tool?.name));

  const allSelected = artifactFiles.length > 0 && selectedFiles.length === artifactFiles.length;
  const activeTabDomId = `${uid}-tab-${activeTabId}`;

  return (
    <div ref={panelRef} className="relative flex h-full w-full flex-col gap-3 overflow-hidden bg-transparent">
      <div className="glass-panel flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">
        {showHitl && (
          <div
            ref={hitlRef}
            role="alert"
            aria-live="assertive"
            className="flex shrink-0 flex-wrap items-start gap-2 border-b border-amber-300/70 bg-amber-50/95 px-3.5 py-2.5"
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[#92400e]" aria-hidden="true" />
            <div className="min-w-0 flex-1 text-[11.5px] text-[#92400e]">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-semibold text-[#92400e]">Human approval required</p>
                <span className="rounded border border-amber-400/70 bg-amber-100 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-[#92400e]">
                  HITL required
                </span>
              </div>
              <p className="mt-0.5 text-amber-900">
                {pendingLabel}
                {pendingApprovalNodes.length === 1 ? " is waiting for approval." : " are waiting for approval."}
              </p>
              {pendingTools.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  {pendingTools.map(({ nodeId, tool }) => (
                    <div key={nodeId} className="rounded-md border border-amber-200 bg-white/80 p-2 text-[11px] text-gray-800">
                      <div className="flex items-center gap-1.5 font-mono font-semibold text-[#92400e]">
                        <Wrench size={11} aria-hidden="true" />
                        <span>{tool.name}</span>
                      </div>
                      {tool.arguments && Object.keys(tool.arguments).length > 0 && (
                        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-gray-700">
                          {JSON.stringify(tool.arguments, null, 2)}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="flex shrink-0 gap-1.5">
              <button
                type="button"
                disabled={actionPending || connectionStatus !== "connected"}
                aria-label={`Deny ${pendingLabel}`}
                onClick={() => handleHitlAction("deny")}
                className="min-h-[28px] rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-[#b91c1c] transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={actionPending || connectionStatus !== "connected"}
                aria-label={`Approve ${pendingLabel}`}
                onClick={() => handleHitlAction("approve")}
                className="min-h-[28px] rounded-md bg-emerald-700 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Approve
              </button>
            </div>
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/45 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium text-gray-800">
            <FileOutput size={13} className="text-gray-600" aria-hidden="true" />
            Output Viewer
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <div className="flex items-center gap-0.5 rounded-md border border-border bg-card p-0.5">
              <button
                type="button"
                aria-pressed={viewMode === "code"}
                disabled={isLiveTab}
                onClick={() => setViewMode("code")}
                title={isLiveTab ? "Switch to an output tab to use Code view" : "Code view"}
                className={`flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  viewMode === "code" && !isLiveTab
                    ? "bg-violet-100 text-violet-700"
                    : "text-gray-600 hover:text-gray-900"
                }`}
              >
                <Code2 size={12} aria-hidden="true" /> Code
              </button>
              <button
                type="button"
                aria-pressed={viewMode === "preview"}
                disabled={isLiveTab}
                onClick={() => setViewMode("preview")}
                title={isLiveTab ? "Switch to an output tab to use Preview view" : "Live preview"}
                className={`flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  viewMode === "preview" && !isLiveTab
                    ? "bg-violet-100 text-violet-700"
                    : "text-gray-600 hover:text-gray-900"
                }`}
              >
                <Eye size={12} aria-hidden="true" /> Preview
              </button>
            </div>
            {onSwapSide && (
              <button
                type="button"
                onClick={onSwapSide}
                aria-label={side === "right" ? "Move output panel to the left" : "Move output panel to the right"}
                title={side === "right" ? "Move panel to the left" : "Move panel to the right"}
                className="rounded-md border border-border bg-card p-1.5 text-gray-600 transition-colors hover:text-gray-900"
              >
                <ArrowLeftRight size={12} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={onToggle}
              aria-label={isOpen ? "Close output panel" : "Open output panel"}
              title={isOpen ? "Close output panel" : "Open output panel"}
              className="rounded-md border border-border bg-card p-1.5 text-gray-600 transition-colors hover:text-gray-900"
            >
              {side === "right" ? (
                <PanelRightClose size={12} aria-hidden="true" />
              ) : (
                <PanelLeftClose size={12} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!hasArtifact}
              className="flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-gray-600 transition-colors hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copiedState === "copied" ? (
                <Check size={12} className="text-[#047857]" aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              {copiedState === "copied" ? "Copied" : copiedState === "error" ? "Copy failed" : "Copy"}
            </button>
            <button
              type="button"
              onClick={openDeploy}
              disabled={!isFinalReady || artifactFiles.length === 0}
              className="flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-gray-600 transition-colors hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download size={12} aria-hidden="true" />
              Export / Deploy
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-white/45 bg-white/10 px-2 py-1.5">
          <div className="flex gap-1" role="tablist" aria-label="Output tabs">
            <button
              ref={(el) => {
                tabRefs.current[0] = el;
              }}
              id={`${uid}-tab-${LIVE_TAB_ID}`}
              type="button"
              role="tab"
              aria-selected={isLiveTab}
              aria-controls={outputPanelId}
              tabIndex={isLiveTab ? 0 : -1}
              onClick={() => setActiveTabId(LIVE_TAB_ID)}
              onKeyDown={(e) => handleTabKeyDown(e, 0)}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                isLiveTab
                  ? "bg-violet-100 text-violet-700 ring-1 ring-violet-300"
                  : "text-gray-700 hover:bg-white/45 hover:text-gray-900"
              }`}
            >
              {isRunning ? (
                <span className="relative flex h-2 w-2" aria-hidden="true">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-violet-500/60 motion-reduce:animate-none" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-violet-700" />
                </span>
              ) : (
                <Radio size={11} className="shrink-0" aria-hidden="true" />
              )}
              Live
            </button>
            {tabs.map((tab, i) => {
              const idx = i + 1;
              const selected = activeTabId === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  id={`${uid}-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={outputPanelId}
                  tabIndex={selected ? 0 : -1}
                  title={tab.label}
                  onClick={() => setActiveTabId(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    selected
                      ? "bg-violet-100 text-violet-700 ring-1 ring-violet-300"
                      : "text-gray-700 hover:bg-white/45 hover:text-gray-900"
                  }`}
                >
                  <FileCode2 size={11} className="shrink-0" aria-hidden="true" />
                  <span className={tab.isFilePath ? "max-w-[160px] truncate" : undefined}>
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div
          id={outputPanelId}
          ref={contentRef}
          className={`min-h-0 flex-1 ${
            isLiveTab ? "overflow-hidden pt-1" : viewMode === "preview" ? "overflow-hidden p-2" : "overflow-y-auto px-4 py-4"
          }`}
          tabIndex={isLiveTab || viewMode === "preview" ? undefined : 0}
          role="tabpanel"
          aria-labelledby={activeTabDomId}
        >
          {isLiveTab && (
            <LiveView
              live={live}
              timeline={agentTimeline}
              results={liveResults}
              health={health}
              workspaceId={workspaceId}
            />
          )}

          {!isLiveTab && !hasArtifact && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-gray-600">
              <FileOutput size={28} className="text-gray-500" aria-hidden="true" />
              <p className="text-[12.5px]">
                {activeTabId === FINAL_TAB_ID && specialistResults.length === 0
                  ? "Run a workflow to see agent outputs here."
                  : "Waiting on this agent's output…"}
              </p>
            </div>
          )}

          {hasArtifact && viewMode === "preview" && (
            <PreviewPane key={`${workspaceId}:${activeTab?.id ?? ""}`} files={previewFiles} />
          )}

          {hasArtifact && viewMode === "code" && activeTab?.isCode && (
            <SyntaxHighlighter
              style={vscDarkPlus}
              language={activeTab.language}
              showLineNumbers
              tabIndex={0}
              customStyle={{
                background: "#0F1218",
                border: "1px solid #232834",
                borderRadius: "8px",
                fontSize: "12.5px",
                margin: 0,
              }}
              lineNumberStyle={{ color: "#7d8590", minWidth: "2.4em" }}
            >
              {stripCodeFence(rawContent).replace(/\n$/, "")}
            </SyntaxHighlighter>
          )}

          {hasArtifact && viewMode === "code" && !activeTab?.isCode && (
            <Markdown>{linkCitations(renderedContent, sourcesFor(activeTab?.id))}</Markdown>
          )}
        </div>

        {(tokens !== null || latencyMs !== null) && (
          <div className="flex shrink-0 items-center gap-4 border-t border-white/45 px-3.5 py-2 font-mono text-[10.5px] tabular-nums text-gray-600">
            {tokens !== null && <span>{tokens.toLocaleString()} tokens</span>}
            {latencyMs !== null && <span>{formatDuration(latencyMs)} model time</span>}
          </div>
        )}
      </div>

      <div className="h-36 shrink-0">
        <EventTerminal logs={logs} connectionStatus={connectionStatus} />
      </div>

      {portalReady && deployOpen && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-sm"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !deploying) closeDeploy();
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={deployTitleId}
            className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-white/60 bg-white p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 id={deployTitleId} className="text-sm font-semibold text-gray-900">
                Deploy / Code Export
              </h3>
              <button
                ref={deployCloseBtnRef}
                type="button"
                disabled={deploying}
                onClick={closeDeploy}
                className="rounded-md p-1 text-lg leading-none text-gray-600 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-40"
                aria-label="Close export dialog"
              >
                ×
              </button>
            </div>
            <p className="mt-1 text-[11.5px] text-gray-600">
              Review generated files, then choose a destination.
            </p>
            <div className="mt-3 flex items-center justify-between text-[11px]">
              <span className="font-medium text-gray-700">
                {selectedFiles.length} of {artifactFiles.length} selected
              </span>
              <button
                type="button"
                disabled={deploying || artifactFiles.length === 0}
                onClick={() =>
                  setSelectedFiles(allSelected ? [] : artifactFiles.map((file) => file.path))
                }
                className="font-medium text-violet-700 hover:underline disabled:opacity-40"
              >
                {allSelected ? "Select none" : "Select all"}
              </button>
            </div>
            <div className="mt-1.5 max-h-44 overflow-y-auto rounded-md border border-gray-200 p-2">
              {artifactFiles.map((file) => (
                <label key={file.path} className="flex items-center gap-2 py-1 text-xs text-gray-800">
                  <input
                    type="checkbox"
                    disabled={deploying}
                    checked={selectedFiles.includes(file.path)}
                    onChange={() =>
                      setSelectedFiles((current) =>
                        current.includes(file.path)
                          ? current.filter((path) => path !== file.path)
                          : [...current, file.path]
                      )
                    }
                  />
                  <span className="min-w-0 truncate font-mono" title={file.path}>
                    {file.path}
                  </span>
                </label>
              ))}
            </div>
            <label className="mt-3 block text-xs font-medium text-gray-800">
              Target environment
              <select
                value={destination}
                disabled={deploying}
                onChange={(event) => setDestination(event.target.value)}
                className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-900"
              >
                <option value="development">Development</option>
                <option value="staging">Staging</option>
                <option value="production">Production</option>
              </select>
            </label>
            {deployMessage && (
              <p
                role={deployIsError ? "alert" : "status"}
                className={`mt-2 break-words text-xs font-medium ${
                  deployIsError ? "text-[#b91c1c]" : "text-[#047857]"
                }`}
              >
                {deployMessage}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={deploying}
                onClick={closeDeploy}
                className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeploy}
                disabled={deploying || selectedFiles.length === 0}
                className="rounded-md bg-purple-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-800 disabled:opacity-40"
              >
                {deploying ? "Packaging…" : "Package and deploy"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}