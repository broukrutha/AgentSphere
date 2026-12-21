"use client";

import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";
import PreviewPane, { type PreviewFile } from "./PreviewPane";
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
} from "lucide-react";
import type { LogEntry, PendingApproval, SpecialistResult, WorkspaceEntry } from "@/lib/types";
import { apiFetch, errorText } from "@/lib/api";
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
  /** Full approval requests (what will run), when the backend sent them. */
  pendingApprovals?: PendingApproval[];
  onAction?: (action: "approve" | "deny", node?: string) => void;
  workspaceId: string;
  openDeploymentRequest?: number;
  previousDrafts?: string[];
  openedFile?: WorkspaceEntry | null;
}

const FINAL_TAB_ID = "__final__";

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
  pendingApprovals = [],
  onAction,
  workspaceId,
  openDeploymentRequest = 0,
  previousDrafts = [],
  openedFile = null,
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
      const response = await apiFetch("/deploy/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: workspaceId, destination, files }),
      });
      if (!response.ok) throw new Error(await errorText(response));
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
        document.body.appendChild(link);
        link.click();
        link.remove();
        // Revoking synchronously can cancel the download in some browsers.
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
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
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[tabs.length - 1];

  useEffect(() => {
    if (openedFile) setActiveTabId(`workspace-${openedFile.path}`);
  }, [openedFile]);

  // FIX 1: Intercept raw HTML/Code that lacks markdown wrappers so ReactMarkdown doesn't delete it
  let activeContent = activeTab?.content ?? "";
  if (activeTabId !== FINAL_TAB_ID && !activeTab?.isCode) {
    if (activeContent.trim().startsWith("<") && !activeContent.includes("```")) {
      activeContent = "```html\n" + activeContent + "\n```";
    }
  }

  const hasArtifact = activeContent.trim().length > 0;
  // Prefer the full requests (they say exactly what will run); fall back to
  // bare node names from older state payloads.
  const approvalItems = useMemo(() => {
    if (pendingApprovals.length > 0) {
      return pendingApprovals.map((a) => {
        let detail = a.kind === "tool" ? JSON.stringify(a.arguments ?? {}, null, 2) : a.task ?? "";
        if (detail.length > 1500) detail = `${detail.slice(0, 1500)}…`;
        return { key: a.interrupt_id, node: a.node, tool: a.kind === "tool" ? a.tool ?? "tool" : null, detail };
      });
    }
    return pendingApprovalNodes.map((node) => ({ key: node, node, tool: null, detail: "" }));
  }, [pendingApprovals, pendingApprovalNodes]);
  const showHitl = approvalItems.length > 0;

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

  const handleCopy = async () => {
    if (!hasArtifact) return;
    await navigator.clipboard.writeText(activeContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="relative flex h-full w-full flex-col gap-3 overflow-hidden bg-transparent">
      <div className=" glass-panel flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">

        {showHitl && (
          <div className="flex max-h-[45%] shrink-0 flex-col gap-2 overflow-y-auto border-b border-status-pending/30 bg-status-pending/10 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[11.5px]">
              <AlertTriangle size={14} className="shrink-0 text-status-pending" />
              <p className="font-medium text-status-pending">Human approval required</p>
              <span className="rounded border border-status-pending/40 bg-status-pending/10 px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-wide text-status-pending">
                HITL
              </span>
              {approvalItems.length > 1 && (
                <div className="ml-auto flex gap-1.5">
                  <button
                    onClick={() => onAction?.("deny")}
                    className="rounded-md border border-status-error/40 bg-status-error/10 px-2 py-0.5 text-[10.5px] font-medium text-status-error hover:bg-status-error/20"
                  >
                    Deny all
                  </button>
                  <button
                    onClick={() => onAction?.("approve")}
                    className="rounded-md bg-status-stable/90 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-status-stable"
                  >
                    Approve all
                  </button>
                </div>
              )}
            </div>
            {approvalItems.map((item) => (
              <div key={item.key} className="rounded-md border border-status-pending/25 bg-white/40 px-2.5 py-2 text-[11.5px] text-amber-800">
                <div className="flex items-start gap-2">
                  <p className="flex-1">
                    <span className="font-medium capitalize">{item.node.replace(/_/g, " ")}</span>
                    {item.tool ? (
                      <>
                        {" "}wants to call <code className="rounded bg-white/70 px-1 font-mono text-[10.5px]">{item.tool}</code>
                      </>
                    ) : (
                      " is waiting to start."
                    )}
                  </p>
                  <div className="flex shrink-0 gap-1.5">
                    <button
                      onClick={() => onAction?.("deny", item.node)}
                      className="rounded-md border border-status-error/40 bg-status-error/10 px-2.5 py-1 text-[11px] font-medium text-status-error hover:bg-status-error/20"
                    >
                      Deny
                    </button>
                    <button
                      onClick={() => onAction?.("approve", item.node)}
                      className="rounded-md bg-status-stable/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-status-stable"
                    >
                      Approve
                    </button>
                  </div>
                </div>
                {item.detail && (
                  <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-words rounded bg-white/60 px-2 py-1 font-mono text-[10.5px] text-gray-700">
                    {item.detail}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="flex shrink-0 items-center justify-between border-b border-white/45 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] font-medium text-gray-700">
            <FileOutput size={13} className="text-gray-500" />
            Output Viewer
          </div>
          <div className="flex items-center gap-1.5">
            <div className="mr-1 hidden items-center gap-0.5 rounded-md border border-border bg-card p-0.5 sm:flex">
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
              className="flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] text-gray-500 transition-colors hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copied ? <Check size={12} className="text-status-stable" /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              onClick={openDeploy}
              disabled={!isFinalReady || artifactFiles.length === 0}
              className="flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] text-gray-500 transition-colors hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download size={12} />
              Export / Deploy
            </button>
          </div>
        </div>

        {deployOpen && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-slate-900/30 p-5 backdrop-blur-sm">
            <div className="w-full max-w-md rounded-xl border border-white/60 bg-white p-4 shadow-xl">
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
          className={`flex-1 ${
            viewMode === "preview" ? "overflow-hidden p-2" : "overflow-y-auto px-4 py-4"
          }`}
        >
          {!hasArtifact && (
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

          {/* FIX 2: Removed prose-invert so text is dark and visible on the glassy background */}
          {hasArtifact && viewMode === "code" && !activeTab?.isCode && (
            <article className="prose prose-sm max-w-none text-gray-800 prose-headings:text-gray-900 prose-a:text-purple-600 prose-code:text-purple-700 prose-strong:text-gray-900">
              <ReactMarkdown
                components={{
                  code({ className, children, ...props }) {
                    const match = /language-(\w+)/.exec(className || "");
                    return match ? (
                      <SyntaxHighlighter
                        style={vscDarkPlus}
                        language={match[1]}
                        PreTag="div"
                        customStyle={{
                          background: "#0F1218",
                          border: "1px solid #232834",
                          borderRadius: "8px",
                          fontSize: "12.5px",
                        }}
                      >
                        {String(children).replace(/\n$/, "")}
                      </SyntaxHighlighter>
                    ) : (
                      <code className="rounded bg-gray-100 px-1.5 py-0.5 text-[12px] font-medium text-purple-600 border border-gray-200" {...props}>
                        {children}
                      </code>
                    );
                  },
                }}
              >
                {activeContent}
              </ReactMarkdown>
            </article>
          )}
        </div>

        {(tokens !== null || latencyMs !== null) && (
          <div className="flex shrink-0 items-center gap-4 border-t border-white/45 px-3.5 py-2 font-mono text-[10.5px] text-gray-500">
            {tokens !== null && <span>{tokens} tokens</span>}
            {latencyMs !== null && <span>{latencyMs}ms latency</span>}
          </div>
        )}
      </div>

      <div className="flex h-32 shrink-0 flex-col overflow-hidden rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">
        <EventTerminal logs={logs} />
      </div>
    </div>
  );
}