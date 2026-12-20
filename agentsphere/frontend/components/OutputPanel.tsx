"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
} from "lucide-react";
import type { AgentTimelineNode, LogEntry, SpecialistResult, WorkspaceEntry } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import { formatDuration, initialLiveRun, linkCitations, type LiveRun, type SourceRef } from "@/lib/liveRun";
import { inferFilename, stripCodeFence, parseFinalArtifact } from "@/lib/inferFilename";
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
  onAction?: (action: "approve" | "deny") => void;
  workspaceId: string;
  openDeploymentRequest?: number;
  previousDrafts?: string[];
  openedFile?: WorkspaceEntry | null;
  live?: LiveRun;
  isRunning?: boolean;
  agentTimeline?: AgentTimelineNode[];
  health?: LlmHealth | null;
}

const FINAL_TAB_ID = "__final__";
const LIVE_TAB_ID = "__live__";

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
  onAction,
  workspaceId,
  openDeploymentRequest = 0,
  previousDrafts = [],
  openedFile = null,
  live = initialLiveRun,
  isRunning = false,
  agentTimeline = [],
  health = null,
}: OutputPanelProps) {
  const [copied, setCopied] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [destination, setDestination] = useState("staging");
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [deploying, setDeploying] = useState(false);
  const [deployMessage, setDeployMessage] = useState("");
  const [viewMode, setViewMode] = useState<"code" | "preview">("code");
  const artifactFiles = useMemo(() => parseFinalArtifact(finalArtifact), [finalArtifact]);

  const openDeploy = () => {
    setSelectedFiles(artifactFiles.map((file) => file.path));
    setDeployMessage("");
    setDeployOpen(true);
  };

  useEffect(() => {
    if (openDeploymentRequest <= 0) return;
    setSelectedFiles(artifactFiles.map((file) => file.path));
    setDeployMessage("");
    setDeployOpen(true);
  }, [openDeploymentRequest, artifactFiles]);

  const handleDeploy = async () => {
    const files = artifactFiles.filter((file) => selectedFiles.includes(file.path));
    if (!files.length) return;
    setDeploying(true);
    setDeployMessage("");
    try {
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000"}/deploy/export`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace_id: workspaceId, destination, files }),
        }
      );
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(detail || `Export failed (HTTP ${response.status})`);
      }
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const result = await response.json();
        setDeployMessage(`Uploaded to S3: ${result.key}`);
      } else {
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `agentsphere-${destination}.zip`;
        link.click();
        URL.revokeObjectURL(url);
        setDeployMessage("Package downloaded.");
      }
    } catch (error) {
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
          };
        })()
      : null;
    return [
      ...specialistTabs,
      ...previousDrafts.map((draft, index) => ({
        id: `draft-${index}`,
        label: `Previous Draft ${index + 1}`,
        content: draft,
        language: "markdown",
        isCode: false,
      })),
      {
        id: FINAL_TAB_ID,
        label: "Final Result",
        content: finalArtifact,
        language: finalInferred.language,
        isCode: false,
      },
      ...(workspaceTab ? [workspaceTab] : []),
    ];
  }, [specialistResults, finalArtifact, previousDrafts, openedFile]);

  const [activeTabId, setActiveTabId] = useState<string>(FINAL_TAB_ID);
  const isLiveTab = activeTabId === LIVE_TAB_ID;
  const activeTab = isLiveTab ? undefined : tabs.find((t) => t.id === activeTabId) ?? tabs[tabs.length - 1];

  useEffect(() => {
    if (openedFile) setActiveTabId(`workspace-${openedFile.path}`);
  }, [openedFile]);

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
    const own = live.nodes[id]?.sources ?? live.nodes[id.split("__")[0]]?.sources;
    if (own?.length) return own;
    if (id === FINAL_TAB_ID) {
      return Object.values(live.nodes).find((n) => n.sources.length > 0)?.sources ?? [];
    }
    return [];
  };

  const liveResults = useMemo(() => {
    const out: Record<string, string> = Object.fromEntries(specialistResults.map((r) => [r.id, r.output]));
    if (finalArtifact) out.merger = finalArtifact;
    return out;
  }, [specialistResults, finalArtifact]);

  // FIX 1: Intercept raw HTML/Code that lacks markdown wrappers so ReactMarkdown doesn't delete it
  let activeContent = activeTab?.content ?? "";
  if (activeTabId !== FINAL_TAB_ID && !activeTab?.isCode) {
    if (activeContent.trim().startsWith("<") && !activeContent.includes("```")) {
      activeContent = "```html\n" + activeContent + "\n```";
    }
  }

  const hasArtifact = !isLiveTab && activeContent.trim().length > 0;
  const showHitl = pendingApprovalNodes.length > 0;

  // Files handed to the Preview pane. The Final Result tab exposes every
  // file the merger produced; other tabs expose just their own content.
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
        content: stripCodeFence(activeContent),
        language: activeTab.language,
      },
    ];
  }, [activeTab, artifactFiles, activeContent, finalArtifact]);

  // Motion: crossfade the viewer when switching tab or Code/Preview, slide
  // the approval banner in, and pop the export dialog in.
  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hitlRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useGSAP(
    () => {
      if (!contentRef.current) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(
          contentRef.current,
          { opacity: 0, y: 6 },
          { opacity: 1, y: 0, duration: DURATION.fast + 0.1, ease: EASE.soft, clearProps: "transform,opacity" }
        );
      });
    },
    { dependencies: [activeTabId, viewMode], scope: panelRef }
  );

  useGSAP(
    () => {
      if (!showHitl || !hitlRef.current) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(
          hitlRef.current,
          { opacity: 0, y: -12 },
          { opacity: 1, y: 0, duration: DURATION.base, ease: EASE.out, clearProps: "transform,opacity" }
        );
      });
    },
    { dependencies: [showHitl], scope: panelRef }
  );

  useGSAP(
    () => {
      if (!deployOpen || !dialogRef.current) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(
          dialogRef.current,
          { opacity: 0, y: 12, scale: 0.96 },
          { opacity: 1, y: 0, scale: 1, duration: DURATION.base, ease: EASE.out, clearProps: "transform,opacity" }
        );
      });
    },
    { dependencies: [deployOpen], scope: panelRef }
  );

  const handleCopy = async () => {
    if (!hasArtifact) return;
    await navigator.clipboard.writeText(activeContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div ref={panelRef} className="relative flex h-full w-full flex-col gap-3 overflow-hidden bg-transparent">
      <div className=" glass-panel flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">

        {showHitl && (
          <div ref={hitlRef} className="flex shrink-0 items-start gap-2 border-b border-status-pending/30 bg-status-pending/10 px-3.5 py-2.5">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-status-pending" />
            <div className="flex-1 text-[11.5px] text-amber-800">
              <div className="flex items-center gap-2">
                <p className="font-medium text-status-pending">Human approval required</p>
                <span className="rounded border border-status-pending/40 bg-status-pending/10 px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-wide text-status-pending">
                  HITL required
                </span>
              </div>
              <p className="mt-0.5 text-amber-700">
                {pendingApprovalNodes.map((name) => name.replace(/_/g, " ")).join(", ")}
                {pendingApprovalNodes.length === 1 ? " is waiting for approval." : " are waiting for approval."}
              </p>
            </div>
            <div className="flex shrink-0 gap-1.5">
              <button
                onClick={() => onAction?.("deny")}
                className="rounded-md border border-status-error/40 bg-status-error/10 px-2.5 py-1 text-[11px] font-medium text-status-error hover:bg-status-error/20"
              >
                Deny
              </button>
              <button
                onClick={() => onAction?.("approve")}
                className="rounded-md bg-status-stable/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-status-stable"
              >
                Approve
              </button>
            </div>
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/45 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium text-gray-700">
            <FileOutput size={13} className="text-gray-500" />
            Output Viewer
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <div className="hidden items-center gap-0.5 rounded-md border border-border bg-card p-0.5 sm:flex">
              <button
                onClick={() => setViewMode("code")}
                title="Code view"
                className={`flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors ${
                  viewMode === "code"
                    ? "bg-accent-soft/25 text-accent"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                <Code2 size={12} /> Code
              </button>
              <button
                onClick={() => setViewMode("preview")}
                title="Live preview"
                className={`flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors ${
                  viewMode === "preview"
                    ? "bg-accent-soft/25 text-accent"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                <Eye size={12} /> Preview
              </button>
            </div>
            <button
              onClick={onSwapSide}
              title={side === "right" ? "Move panel to the left" : "Move panel to the right"}
              className="rounded-md border border-border bg-card p-1.5 text-gray-500 transition-colors hover:text-gray-700"
            >
              <ArrowLeftRight size={12} />
            </button>
            <button
              onClick={onToggle}
              title={isOpen ? "Close output panel" : "Open output panel"}
              className="rounded-md border border-border bg-card p-1.5 text-gray-500 transition-colors hover:text-gray-700"
            >
              {side === "right" ? <PanelRightClose size={12} /> : <PanelLeftClose size={12} />}
            </button>
            <button
              onClick={handleCopy}
              disabled={!hasArtifact}
              className="flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-[11px] text-gray-500 transition-colors hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copied ? <Check size={12} className="text-status-stable" /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              onClick={openDeploy}
              disabled={!isFinalReady || artifactFiles.length === 0}
              className="flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-[11px] text-gray-500 transition-colors hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download size={12} />
              Export / Deploy
            </button>
          </div>
        </div>

        {deployOpen && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-slate-900/30 p-5 backdrop-blur-sm">
            <div ref={dialogRef} className="w-full max-w-md rounded-xl border border-white/60 bg-white p-4 shadow-xl">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-gray-800">Deploy / Code Export</h3>
                <button onClick={() => setDeployOpen(false)} className="text-lg text-gray-400" aria-label="Close">×</button>
              </div>
              <p className="mt-1 text-[11px] text-gray-500">Review generated files, then choose a destination.</p>
              <div className="mt-3 max-h-40 overflow-y-auto rounded border border-gray-200 p-2">
                {artifactFiles.map((file) => (
                  <label key={file.path} className="flex items-center gap-2 py-1 text-xs text-gray-700">
                    <input
                      type="checkbox"
                      checked={selectedFiles.includes(file.path)}
                      onChange={() => setSelectedFiles((current) =>
                        current.includes(file.path) ? current.filter((path) => path !== file.path) : [...current, file.path]
                      )}
                    />
                    <span className="font-mono">{file.path}</span>
                  </label>
                ))}
              </div>
              <label className="mt-3 block text-xs font-medium text-gray-700">
                Target environment
                <select value={destination} onChange={(event) => setDestination(event.target.value)} className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-xs">
                  <option value="development">Development</option>
                  <option value="staging">Staging</option>
                  <option value="production">Production</option>
                </select>
              </label>
              {deployMessage && <p className="mt-2 break-words text-xs text-gray-600">{deployMessage}</p>}
              <div className="mt-4 flex justify-end gap-2">
                <button onClick={() => setDeployOpen(false)} className="rounded border border-gray-300 px-3 py-1.5 text-xs text-gray-600">Cancel</button>
                <button onClick={handleDeploy} disabled={deploying || selectedFiles.length === 0} className="rounded bg-purple-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">
                  {deploying ? "Packaging…" : "Package and deploy"}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-white/45 bg-white/10 px-2 py-1.5">
          <div className="flex gap-1">
            <button
              onClick={() => setActiveTabId(LIVE_TAB_ID)}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                isLiveTab
                  ? "bg-purple-100 text-purple-700 ring-1 ring-purple-300"
                  : "text-gray-600 hover:bg-white/40 hover:text-gray-800"
              }`}
            >
              {isRunning ? (
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-running/60 motion-reduce:animate-none" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-status-running" />
                </span>
              ) : (
                <Radio size={11} className="shrink-0" />
              )}
              Live
            </button>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTabId(tab.id)}
                className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  activeTabId === tab.id
                    ? "bg-purple-100 text-purple-700 ring-1 ring-purple-300"
                    : "text-gray-600 hover:bg-white/40 hover:text-gray-800"
                }`}
              >
                <FileCode2 size={11} className="shrink-0" />
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div
          ref={contentRef}
          className={`min-h-0 flex-1 ${
            isLiveTab ? "overflow-hidden pt-1" : viewMode === "preview" ? "overflow-hidden p-2" : "overflow-y-auto px-4 py-4"
          }`}
          tabIndex={isLiveTab || viewMode === "preview" ? undefined : 0}
          role={isLiveTab ? undefined : "region"}
          aria-label={isLiveTab ? undefined : `${activeTab?.label ?? "Output"} content`}
        >
          {isLiveTab && <LiveView live={live} timeline={agentTimeline} results={liveResults} health={health} />}

          {!isLiveTab && !hasArtifact && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-gray-500">
              <FileOutput size={28} className="text-gray-400" />
              <p className="text-[12.5px]">
                {activeTabId === FINAL_TAB_ID && specialistResults.length === 0
                  ? "Run a workflow to see agent outputs here."
                  : "Waiting on this agent's output…"}
              </p>
            </div>
          )}

          {hasArtifact && viewMode === "preview" && <PreviewPane files={previewFiles} />}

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
              lineNumberStyle={{ color: "#3a4150", minWidth: "2.4em" }}
            >
              {stripCodeFence(activeContent).replace(/\n$/, "")}
            </SyntaxHighlighter>
          )}

          {hasArtifact && viewMode === "code" && !activeTab?.isCode && (
            <Markdown>{linkCitations(activeContent, sourcesFor(activeTab?.id))}</Markdown>
          )}
        </div>

        {(tokens !== null || latencyMs !== null) && (
          <div className="flex shrink-0 items-center gap-4 border-t border-white/45 px-3.5 py-2 font-mono text-[10.5px] text-gray-500">
            {tokens !== null && <span>{tokens.toLocaleString()} tokens</span>}
            {latencyMs !== null && <span>{formatDuration(latencyMs)} model time</span>}
          </div>
        )}
      </div>

      <div className="flex h-32 shrink-0 flex-col overflow-hidden rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">
        <EventTerminal logs={logs} />
      </div>
    </div>
  );
}