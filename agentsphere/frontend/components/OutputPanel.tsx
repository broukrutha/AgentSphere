"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeftRight, Download, FileClock, FileOutput, FileText, Radio, Workflow, X } from "lucide-react";
import type { AgentTimelineNode, ExecutionPlan, LogEntry, SpecialistResult, WorkspaceEntry } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import { formatDuration, linkCitations, type LiveRun, type SourceRef } from "@/lib/liveRun";
import { inferFilename, stripCodeFence, type ArtifactFile } from "@/lib/inferFilename";
import { baseAgentId } from "@/lib/agents";
import { kindOf, type PreviewFile } from "@/lib/preview";
import { DURATION, EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import { onTabKeys } from "@/lib/tabs";
import { useSlidingIndicator } from "@/hooks/useMotion";
import AgentIcon from "./AgentIcon";
import CopyButton from "./CopyButton";
import EventTerminal from "./EventTerminal";
import LiveDot from "./LiveDot";
import LiveView from "./LiveView";

// Markdown, highlighting and previews load with the first output, not with
// the page: an empty workspace has nothing to render with them.
const Loading = () => <div className="skeleton h-2.5 w-2/3" />;
const ArtifactFiles = dynamic(() => import("./ArtifactFiles"), { ssr: false, loading: Loading });
const CodeBlock = dynamic(() => import("./CodeBlock"), { ssr: false, loading: Loading });
const Markdown = dynamic(() => import("./Markdown"), { ssr: false, loading: Loading });
const PreviewPane = dynamic(() => import("./PreviewPane"), { ssr: false, loading: Loading });
const RunGraph = dynamic(() => import("./run/RunGraph"), { ssr: false, loading: Loading });

/** What to show when the details open; a new object each time. */
export interface OutputRequest {
  /** An agent's id, or nothing for whatever the run is at. */
  id?: string;
  /** Keep the run visible with activity alongside it. */
  activity?: boolean;
}

interface OutputPanelProps {
  specialistResults: SpecialistResult[];
  finalArtifact: string;
  /** The files inside finalArtifact. */
  artifactFiles: ArtifactFile[];
  tokens: number | null;
  latencyMs: number | null;
  previousDrafts: string[];
  /** A new object each time a file is opened. */
  openedFile: WorkspaceEntry | null;
  request: OutputRequest | null;
  logs: LogEntry[];
  live: LiveRun;
  isRunning: boolean;
  agentTimeline: AgentTimelineNode[];
  executionPlan: ExecutionPlan;
  onReview: () => void;
  health: LlmHealth | null;
  /** Undefined where the panel fills the screen. */
  side?: "left" | "right";
  onExport: () => void;
  onSwapSide: () => void;
  onClose: () => void;
}

interface Tab {
  id: string;
  label: string;
  icon: ReactNode;
  /** Shown in the toolbar; its extension decides the preview. */
  filename: string;
  content: string;
  language: string;
  isCode: boolean;
}

const LIVE = "live";
const GRAPH = "graph";
const FINAL = "final";
const requestedTab = (request: OutputRequest) => request.activity ? LIVE : request.id ?? null;
const VISUAL = new Set(["html", "svg", "csv", "json"]);

export default function OutputPanel({
  specialistResults,
  finalArtifact,
  artifactFiles,
  tokens,
  latencyMs,
  previousDrafts,
  openedFile,
  request,
  logs,
  live,
  isRunning,
  agentTimeline,
  executionPlan,
  onReview,
  health,
  side,
  onExport,
  onSwapSide,
  onClose,
}: OutputPanelProps) {
  const [view, setView] = useState<"code" | "preview">("preview");
  // null = follow the run: Live while it works, the result once it is done.
  const [picked, setPicked] = useState<string | null>(() => request ? requestedTab(request) : null);

  const tabs = useMemo<Tab[]>(() => {
    const list: Tab[] = [];
    if (finalArtifact.trim()) {
      list.push({
        id: FINAL,
        label: "Result",
        icon: <FileOutput size={13} aria-hidden />,
        filename: artifactFiles.length === 1 ? artifactFiles[0].path : "result.md",
        content: finalArtifact,
        language: "markdown",
        isCode: false,
      });
    }
    for (const result of specialistResults) {
      const inferred = inferFilename(result.filename ?? result.label, result.output);
      list.push({
        id: result.id,
        label: result.label,
        icon: <AgentIcon id={result.id} size={13} />,
        filename: inferred.filename,
        content: result.output,
        language: inferred.language,
        isCode: inferred.isCode,
      });
    }
    previousDrafts.forEach((draft, i) =>
      list.push({
        id: `draft-${i}`,
        label: `Draft ${i + 1}`,
        icon: <FileClock size={13} aria-hidden />,
        filename: `draft-${i + 1}.md`,
        content: draft,
        language: "markdown",
        isCode: false,
      })
    );
    if (openedFile) {
      const content = openedFile.content ?? "";
      list.push({
        id: `file-${openedFile.path}`,
        label: openedFile.name,
        icon: <FileText size={13} aria-hidden />,
        content,
        ...inferFilename(openedFile.path, content),
      });
    }
    return list;
  }, [specialistResults, finalArtifact, artifactFiles, previousDrafts, openedFile]);

  useEffect(() => {
    if (openedFile) setPicked(`file-${openedFile.path}`);
  }, [openedFile]);

  // An agent that is still writing has no output yet: its text is under Live.
  useEffect(() => {
    if (request) setPicked(requestedTab(request));
  }, [request]);

  // A new run takes the panel back to following along.
  const phase = useRef(live.phase);
  useEffect(() => {
    const previous = phase.current;
    phase.current = live.phase;
    if (live.phase === "running" && previous !== "running" && previous !== "paused") setPicked(null);
  }, [live.phase]);

  const following = !isRunning && tabs.some((tab) => tab.id === FINAL) ? FINAL : LIVE;
  const activeId = picked === LIVE || picked === GRAPH || tabs.some((tab) => tab.id === picked) ? picked! : following;
  const activeTab = tabs.find((tab) => tab.id === activeId);

  // Sources found by research, for turning [n] markers into links.
  const sources = useMemo<SourceRef[]>(() => {
    const own = live.nodes[activeId]?.sources ?? live.nodes[baseAgentId(activeId)]?.sources;
    if (own?.length) return own;
    if (activeId !== FINAL) return [];
    return Object.values(live.nodes).find((node) => node.sources.length > 0)?.sources ?? [];
  }, [live.nodes, activeId]);

  const liveResults = useMemo(() => {
    const out: Record<string, string> = Object.fromEntries(specialistResults.map((r) => [r.id, r.output]));
    if (finalArtifact) out.merger = finalArtifact;
    return out;
  }, [specialistResults, finalArtifact]);

  // Raw HTML without a fence would be dropped by the markdown renderer.
  const document =
    activeTab && !activeTab.isCode && activeTab.content.trim().startsWith("<") && !activeTab.content.includes("```")
      ? "```html\n" + activeTab.content + "\n```"
      : activeTab?.content ?? "";

  // The result previews every file the merger produced, so a page finds its
  // own stylesheet; other tabs preview just their own content.
  const previewFiles = useMemo<PreviewFile[]>(() => {
    if (!activeTab) return [];
    if (activeTab.id === FINAL && artifactFiles.length > 0) return artifactFiles;
    return [{ path: activeTab.filename, content: stripCodeFence(activeTab.content), language: activeTab.language }];
  }, [activeTab, artifactFiles]);
  const canPreview = previewFiles.some((file) => VISUAL.has(kindOf(file)));
  const previewing = canPreview && view === "preview";

  const contentRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  useSlidingIndicator(tabsRef, indicatorRef, activeId);
  // The first time, the sheet can be open before this code has loaded.
  useEffect(() => {
    const tabs = tabsRef.current;
    if (tabs?.closest("dialog")?.contains(tabs.ownerDocument.activeElement)) {
      tabs.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
    }
  }, []);

  useGSAP(
    () => {
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from(contentRef.current, { opacity: 0, y: 6, duration: DURATION.fast + 0.1, ease: EASE.soft, clearProps: "transform,opacity" });
      });
    },
    { dependencies: [activeId, previewing], scope: contentRef }
  );

  const tabButton = (id: string, label: string, icon: ReactNode) => (
    <button
      key={id}
      type="button"
      role="tab"
      id={`output-tab-${id}`}
      aria-selected={activeId === id}
      aria-controls="output-content"
      data-active={activeId === id}
      tabIndex={activeId === id ? 0 : -1}
      data-autofocus={activeId === id ? true : undefined}
      onClick={() => setPicked(id === following ? null : id)}
      className={`relative z-10 flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[12.5px] font-medium transition-colors ${
        activeId === id ? "text-accent-fg" : "text-ink-muted hover:text-ink"
      }`}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div className="flex h-full w-full flex-col">
      <section aria-label="Output" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-14 shrink-0 items-center gap-1 border-b border-line px-2">
          <div ref={tabsRef} role="tablist" aria-label="Outputs" onKeyDown={onTabKeys} className="no-scrollbar relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto py-1">
            <span ref={indicatorRef} aria-hidden className="pointer-events-none absolute left-0 top-0 rounded-lg bg-accent-soft opacity-0" />
            {tabButton(LIVE, "Live", isRunning ? <LiveDot /> : <Radio size={13} aria-hidden />)}
            {tabs.map((tab) => tabButton(tab.id, tab.label, tab.icon))}
            {tabButton(GRAPH, "Graph", <Workflow size={13} aria-hidden />)}
          </div>
          <div className="flex shrink-0">
            {side && (
              <button
                type="button"
                onClick={onSwapSide}
                className="icon-btn"
                aria-label={`Move the details to the ${side === "right" ? "left" : "right"}`}
                title={`Move the details to the ${side === "right" ? "left" : "right"}`}
              >
                <ArrowLeftRight size={15} aria-hidden />
              </button>
            )}
            <button type="button" onClick={onClose} className="icon-btn" aria-label="Close the details" title="Close the details">
              <X size={18} aria-hidden />
            </button>
          </div>
        </div>

        {activeTab && (
          <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line bg-surface-raised pl-4 pr-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-muted" title={activeTab.filename}>
              {activeTab.id === FINAL && artifactFiles.length > 1 ? `${artifactFiles.length} files` : activeTab.filename}
            </span>
            {canPreview && (
              <div role="group" aria-label="View" className="flex shrink-0 rounded-lg border border-line bg-surface p-0.5">
                {(["code", "preview"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={view === mode}
                    onClick={() => setView(mode)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                      view === mode ? "bg-accent-soft text-accent-fg" : "text-ink-muted hover:text-ink"
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            )}
            <CopyButton text={activeTab.content} label={activeTab.label} />
            {activeTab.id === FINAL && artifactFiles.length > 0 && (
              <button type="button" onClick={onExport} className="btn btn-sm btn-ghost">
                <Download size={13} aria-hidden />
                Export
              </button>
            )}
          </div>
        )}

        <div
          ref={contentRef}
          id="output-content"
          role="tabpanel"
          aria-labelledby={`output-tab-${activeId}`}
          tabIndex={activeTab && !previewing ? 0 : undefined}
          className={`min-h-0 flex-1 focus-visible:!outline-offset-[-2px] ${
            activeTab ? (previewing ? "p-2.5" : "overflow-y-auto p-4") : ""
          }`}
        >
          {activeId === GRAPH ? (
            <RunGraph agentTimeline={agentTimeline} executionPlan={executionPlan} isRunning={isRunning} onReview={onReview} live={live} />
          ) : !activeTab ? (
            <LiveView live={live} timeline={agentTimeline} results={liveResults} health={health} />
          ) : previewing ? (
            <PreviewPane files={previewFiles} />
          ) : !activeTab.content.trim() ? (
            <p className="flex h-full items-center justify-center px-6 text-center text-[13px] text-ink-muted">
              {openedFile && activeId === `file-${openedFile.path}` && openedFile.content === undefined
                ? "This file is not text, so it cannot be shown here or sent to the agents."
                : "This file is empty."}
            </p>
          ) : activeTab.id === FINAL && artifactFiles.length > 0 ? (
            <ArtifactFiles files={artifactFiles} artifact={finalArtifact} cite={(text) => linkCitations(text, sources)} />
          ) : activeTab.isCode ? (
            <CodeBlock code={stripCodeFence(activeTab.content)} language={activeTab.language} lineNumbers toolbar={false} />
          ) : (
            <Markdown>{linkCitations(document, sources)}</Markdown>
          )}
        </div>

        {activeTab && Boolean(tokens || latencyMs) && (
          <div className="flex shrink-0 items-center gap-4 border-t border-line px-4 py-2 font-mono text-meta tabular-nums text-ink-muted">
            {tokens ? <span>{tokens.toLocaleString()} tokens</span> : null}
            {latencyMs ? <span>{formatDuration(latencyMs)} model time</span> : null}
          </div>
        )}
      </section>

      <EventTerminal logs={logs} />
    </div>
  );
}
