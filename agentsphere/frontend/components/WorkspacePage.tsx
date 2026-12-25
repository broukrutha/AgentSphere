"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Menu, PanelRightOpen, X } from "lucide-react";
import TopNav from "@/components/TopNav";
import LeftDrawer from "@/components/LeftDrawer";
import CenterCanvas from "@/components/CenterCanvas";
import OutputPanel from "@/components/OutputPanel";
import type { PendingToolInfo } from "@/components/AgentGraphNode";
import { useAgentSocket } from "@/hooks/useAgentSocket";
import { useLlmHealth } from "@/hooks/useLlmHealth";
import type { Workspace, WorkspaceEntry } from "@/lib/types";
import { parseFinalArtifact } from "@/lib/inferFilename";
import NewWorkspaceModal from "@/components/NewWorkspaceModal";
import { makeWorkspaceId, saveWorkspaceName, fetchWorkspaceName } from "@/lib/workspaceApi";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

// Fixed deterministic string used for the very first render on both server and
// client so hydration always matches. Real random/localStorage IDs resolve
// client-side after mount inside useEffect.
const SSR_PLACEHOLDER_ID = "ws_pending";

const INITIAL_WORKSPACE: Workspace = {
  id: SSR_PLACEHOLDER_ID,
  name: "Untitled Workspace",
  createdAt: 0,
};

// Whitelist of extensions safe to read as text. Anything not matching this list
// (and not a text/* or +json/+xml MIME type) is treated as binary and skipped.
const TEXT_FILE_EXTENSIONS = [
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss", ".less",
  ".yml", ".yaml", ".xml", ".toml", ".ini",
  ".sh", ".bash", ".sql", ".log", ".env.example",
];

const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per-file cap
const MAX_FILE_CONTEXT_CHARS = 300_000;
const MIN_OUTPUT_WIDTH = 280;
const MAX_OUTPUT_WIDTH_CAP = 600;

interface Notice {
  kind: "error" | "warning";
  message: string;
}

interface WorkspaceListItem {
  thread_id?: string;
  name?: string | null;
  created_at?: string | null;
}

function safeStorageGet(key: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore quota / private-browsing storage errors.
  }
}

function normalizePath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isSensitiveEnvFile(path: string): boolean {
  const base = normalizePath(path).split("/").pop()?.toLowerCase() ?? "";
  if (base === ".env.example") return false;
  return base === ".env" || base.startsWith(".env.");
}

function isTextFile(file: File): boolean {
  const type = file.type.toLowerCase();
  if (type.startsWith("text/")) return true;
  if (type === "application/json" || type.endsWith("+json")) return true;
  if (type === "application/xml" || type.endsWith("+xml")) return true;

  const lowerName = file.name.toLowerCase();
  return TEXT_FILE_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
}

async function extractErrorDetail(response: Response, fallback: string): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw) return fallback;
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
      if (msgs.length > 0) return msgs.join("; ");
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message;
  } catch {
    // Raw text fallback below.
  }
  return raw;
}

interface WorkspacePageProps {
  initialWorkspaceId?: string;
}

export default function WorkspacePage({ initialWorkspaceId }: WorkspacePageProps) {
  const router = useRouter();
  const routeWorkspace = initialWorkspaceId
    ? { id: initialWorkspaceId, name: "Untitled Workspace", createdAt: 0 }
    : INITIAL_WORKSPACE;

  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(routeWorkspace.id);
  const activeWorkspaceIdRef = useRef<string>(routeWorkspace.id);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([routeWorkspace]);
  const workspacesRef = useRef<Workspace[]>(workspaces);
  const [workspaceEntries, setWorkspaceEntries] = useState<Record<string, WorkspaceEntry[]>>({});
  const workspaceEntriesRef = useRef<Record<string, WorkspaceEntry[]>>(workspaceEntries);

  useEffect(() => {
    activeWorkspaceIdRef.current = activeWorkspaceId;
  }, [activeWorkspaceId]);

  useEffect(() => {
    workspacesRef.current = workspaces;
  }, [workspaces]);

  useEffect(() => {
    workspaceEntriesRef.current = workspaceEntries;
  }, [workspaceEntries]);

  const [importedWorkspaces, setImportedWorkspaces] = useState<Record<string, boolean>>({});
  const [deploymentRequest, setDeploymentRequest] = useState(0);
  const [openedFile, setOpenedFile] = useState<WorkspaceEntry | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // Sizing, visibility, and responsive sheet state.
  const [outputWidth, setOutputWidth] = useState<number | null>(null);
  const [measuredOutputWidth, setMeasuredOutputWidth] = useState(420);
  const [viewportWidth, setViewportWidth] = useState(1280);
  const [isResizing, setIsResizing] = useState(false);
  const [isOutputOpen, setIsOutputOpen] = useState(true);
  const [isLeftDrawerMobileOpen, setIsLeftDrawerMobileOpen] = useState(false);
  const [isOutputMobileOpen, setIsOutputMobileOpen] = useState(false);
  const [isDesktopLg, setIsDesktopLg] = useState(true);
  const [isNameModalOpen, setIsNameModalOpen] = useState(false);
  const [outputSide, setOutputSide] = useState<"left" | "right">("right");
  const outputWrapRef = useRef<HTMLDivElement>(null);
  const outputPanelHostRef = useRef<HTMLDivElement>(null);

  // Sync activeWorkspaceId when initialWorkspaceId prop changes across navigations.
  useEffect(() => {
    if (initialWorkspaceId) {
      setActiveWorkspaceId(initialWorkspaceId);
      setWorkspaces((prev) =>
        prev.some((ws) => ws.id === initialWorkspaceId)
          ? prev
          : [{ id: initialWorkspaceId, name: "Untitled Workspace", createdAt: Date.now() }, ...prev]
      );
      setOpenedFile(null);
      safeStorageSet("agentsphere_active_workspace", initialWorkspaceId);
      return;
    }

    const saved = safeStorageGet("agentsphere_active_workspace");
    const resolvedId = saved || makeWorkspaceId();
    setActiveWorkspaceId(resolvedId);
    setWorkspaces((prev) => {
      const filtered = prev.filter((ws) => ws.id !== SSR_PLACEHOLDER_ID);
      if (filtered.some((ws) => ws.id === resolvedId)) return filtered;
      return [{ id: resolvedId, name: "Untitled Workspace", createdAt: Date.now() }, ...filtered];
    });
    if (!saved) {
      safeStorageSet("agentsphere_active_workspace", resolvedId);
    }
  }, [initialWorkspaceId]);

  // Populate workspaces from GET /workspaces on mount, merging cleanly with local list.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE_URL}/workspaces`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        return (await response.json()) as { workspaces?: WorkspaceListItem[] };
      })
      .then((data) => {
        if (cancelled || !data || !Array.isArray(data.workspaces)) return;
        const remoteWorkspaces: Workspace[] = data.workspaces
          .filter((item): item is WorkspaceListItem & { thread_id: string } => Boolean(item.thread_id))
          .map((item) => ({
            id: item.thread_id,
            name: item.name?.trim() || item.thread_id,
            createdAt: item.created_at ? Date.parse(item.created_at) || 0 : 0,
          }));
        if (remoteWorkspaces.length === 0) return;
        setWorkspaces((prev) => {
          const byId = new Map<string, Workspace>();
          for (const ws of prev) {
            if (ws.id === SSR_PLACEHOLDER_ID) continue;
            byId.set(ws.id, ws);
          }
          for (const remote of remoteWorkspaces) {
            const existing = byId.get(remote.id);
            if (!existing) {
              byId.set(remote.id, remote);
            } else {
              byId.set(remote.id, {
                ...existing,
                name:
                  remote.name !== remote.id
                    ? remote.name
                    : existing.name !== "Untitled Workspace"
                      ? existing.name
                      : remote.name,
                createdAt: existing.createdAt || remote.createdAt,
              });
            }
          }
          return Array.from(byId.values());
        });
      })
      .catch(() => {
        // Gracefully fall back to local workspace list when backend is offline.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Read saved output panel side after mount to avoid hydration mismatches.
  useEffect(() => {
    const saved = safeStorageGet("agentsphere_output_side");
    if (saved === "left" || saved === "right") setOutputSide(saved);
  }, []);

  // Track viewport size and lg breakpoint; clamp outputWidth on resize.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mqLg = window.matchMedia("(min-width: 1024px)");
    const mqMd = window.matchMedia("(min-width: 768px)");
    const syncViewport = () => {
      const vw = window.innerWidth;
      setViewportWidth(vw);
      setIsDesktopLg(mqLg.matches);
      if (mqLg.matches) setIsOutputMobileOpen(false);
      if (mqMd.matches) setIsLeftDrawerMobileOpen(false);
      const maxWidth = Math.max(MIN_OUTPUT_WIDTH, Math.min(MAX_OUTPUT_WIDTH_CAP, Math.round(vw * 0.5)));
      setOutputWidth((prev) => (prev === null ? null : Math.min(maxWidth, Math.max(MIN_OUTPUT_WIDTH, prev))));
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    mqLg.addEventListener("change", syncViewport);
    mqMd.addEventListener("change", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      mqLg.removeEventListener("change", syncViewport);
      mqMd.removeEventListener("change", syncViewport);
    };
  }, []);

  // Observe actual rendered width of the desktop OutputPanel for accurate aria-valuenow.
  useEffect(() => {
    const el = outputWrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number" && width > 0) {
        setMeasuredOutputWidth(Math.round(width));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Mark collapsed desktop OutputPanel inert in React 18 cleanly via DOM property.
  useEffect(() => {
    const el = outputPanelHostRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = !isOutputOpen;
    }
  }, [isOutputOpen]);

  // Close mobile/tablet slide-overs on Escape.
  useEffect(() => {
    if (!isLeftDrawerMobileOpen && !isOutputMobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsLeftDrawerMobileOpen(false);
        setIsOutputMobileOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isLeftDrawerMobileOpen, isOutputMobileOpen]);

  const hasImportedFiles = useMemo(
    () => Object.values(importedWorkspaces).some(Boolean),
    [importedWorkspaces]
  );

  // Warn before tab unload only when local files were imported in this session.
  useEffect(() => {
    if (!hasImportedFiles) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasImportedFiles]);

  const swapOutputSide = () =>
    setOutputSide((prev) => {
      const next = prev === "right" ? "left" : "right";
      safeStorageSet("agentsphere_output_side", next);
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

  const socket = useAgentSocket(activeWorkspaceId);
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
  } = socket;
  const pendingToolApprovals = (
    socket as typeof socket & {
      pendingToolApprovals?: Record<string, PendingToolInfo>;
    }
  ).pendingToolApprovals;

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

  // Merge generated files strictly by full normalized path (never basename).
  useEffect(() => {
    if (!isFinalReady || !finalArtifact.trim()) return;
    const generatedFiles = parseFinalArtifact(finalArtifact);
    if (generatedFiles.length === 0) return;

    setWorkspaceEntries((previous) => {
      const current = previous[activeWorkspaceId] ?? [];
      const byPath = new Map(current.map((entry) => [normalizePath(entry.path), entry]));
      for (const file of generatedFiles) {
        const normalized = normalizePath(file.path);
        const existing = byPath.get(normalized);
        byPath.set(normalized, {
          id: existing?.id ?? `file_${crypto.randomUUID()}`,
          name: normalized.split("/").pop() || normalized,
          path: normalized,
          kind: "file",
          size: new Blob([file.content]).size,
          content: file.content,
        });
      }
      return { ...previous, [activeWorkspaceId]: Array.from(byPath.values()) };
    });
  }, [activeWorkspaceId, finalArtifact, isFinalReady]);

  const handleSelectWorkspace = useCallback(
    (id: string) => {
      setOpenedFile(null);
      setActiveWorkspaceId(id);
      safeStorageSet("agentsphere_active_workspace", id);
      router.push(`/workspace/${encodeURIComponent(id)}`);
    },
    [router]
  );

  const handleCreateWorkspace = async (name: string) => {
    const id = makeWorkspaceId();
    await saveWorkspaceName(id, name); // throws -> modal shows the error

    const ws: Workspace = { id, name, createdAt: Date.now() };
    setWorkspaces((prev) => [...prev, ws]);
    setOpenedFile(null);
    setActiveWorkspaceId(ws.id);
    safeStorageSet("agentsphere_active_workspace", ws.id);
    router.push(`/workspace/${encodeURIComponent(ws.id)}`);
  };

  const handleDeleteWorkspace = async (idToDelete: string): Promise<boolean> => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/workspace/${encodeURIComponent(idToDelete)}`,
        { method: "DELETE" }
      );

      if (!response.ok) {
        const detail = await extractErrorDetail(
          response,
          `Delete failed with HTTP ${response.status}`
        );
        throw new Error(detail);
      }
    } catch (error) {
      console.error("Failed to delete workspace from backend:", error);
      setNotice({
        kind: "error",
        message:
          error instanceof Error
            ? error.message
            : "Failed to delete workspace. Please try again.",
      });
      return false;
    }

    const deletingActive = activeWorkspaceIdRef.current === idToDelete;

    setWorkspaceEntries((prev) => {
      const next = { ...prev };
      delete next[idToDelete];
      return next;
    });
    setImportedWorkspaces((prev) => {
      const next = { ...prev };
      delete next[idToDelete];
      return next;
    });

    if (deletingActive) {
      setOpenedFile(null);
    }

    const remainingNow = workspacesRef.current.filter((ws) => ws.id !== idToDelete);
    const fallback: Workspace | null = deletingActive
      ? remainingNow[0] ?? {
          id: makeWorkspaceId(),
          name: "Untitled Workspace",
          createdAt: Date.now(),
        }
      : null;

    setWorkspaces((prev) => {
      const remaining = prev.filter((ws) => ws.id !== idToDelete);
      if (remaining.length > 0) return remaining;
      if (fallback) return [fallback];
      return [
        {
          id: makeWorkspaceId(),
          name: "Untitled Workspace",
          createdAt: Date.now(),
        },
      ];
    });

    if (deletingActive && fallback) {
      setActiveWorkspaceId(fallback.id);
      safeStorageSet("agentsphere_active_workspace", fallback.id);
      if (initialWorkspaceId) {
        router.replace(`/workspace/${encodeURIComponent(fallback.id)}`);
      }
    }

    return true;
  };

  const handleDeploymentClick = () => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      if (isOutputMobileOpen) {
        setDeploymentRequest((value) => value + 1);
      } else {
        setIsOutputMobileOpen(true);
        window.requestAnimationFrame(() => {
          setDeploymentRequest((value) => value + 1);
        });
      }
    } else {
      setIsOutputOpen(true);
      setDeploymentRequest((value) => value + 1);
    }
  };

  const handleOpenFile = (entry: WorkspaceEntry) => {
    setOpenedFile(entry);
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setIsOutputMobileOpen(true);
    } else {
      setIsOutputOpen(true);
    }
  };

  const handleImportFiles = async (files: File[]) => {
    const targetWorkspaceId = activeWorkspaceIdRef.current;
    const warnings: string[] = [];
    const seenInBatch = new Set<string>();
    const importedEntries: WorkspaceEntry[] = [];

    for (const file of files) {
      const path = normalizePath(file.webkitRelativePath || file.name);
      if (!path || seenInBatch.has(path)) continue;
      seenInBatch.add(path);

      if (isSensitiveEnvFile(path)) {
        warnings.push(`Skipped "${path}" to avoid uploading secrets.`);
        continue;
      }

      if (file.size > MAX_SINGLE_FILE_BYTES) {
        warnings.push(`Skipped "${path}" (exceeds 5 MB limit).`);
        continue;
      }

      if (!isTextFile(file)) {
        warnings.push(`Skipped content of binary/unsupported file "${path}" (listed for reference only).`);
        importedEntries.push({
          id: `file_${crypto.randomUUID()}`,
          name: file.name,
          path,
          kind: "file",
          size: file.size,
          content: undefined,
        });
        continue;
      }

      try {
        const content = await file.text();
        importedEntries.push({
          id: `file_${crypto.randomUUID()}`,
          name: file.name,
          path,
          kind: "file",
          size: file.size,
          content,
        });
      } catch {
        warnings.push(`Could not read "${path}".`);
      }
    }

    if (importedEntries.length > 0) {
      const existingNow = workspaceEntriesRef.current[targetWorkspaceId] ?? [];
      const previewByPath = new Map(existingNow.map((entry) => [normalizePath(entry.path), entry]));
      for (const entry of importedEntries) {
        previewByPath.set(normalizePath(entry.path), entry);
      }
      const combinedChars = Array.from(previewByPath.values()).reduce(
        (sum, entry) => sum + (entry.content?.length ?? 0),
        0
      );

      setWorkspaceEntries((prev) => {
        const existing = prev[targetWorkspaceId] ?? [];
        const byPath = new Map(existing.map((entry) => [normalizePath(entry.path), entry]));
        for (const entry of importedEntries) {
          byPath.set(normalizePath(entry.path), entry);
        }
        return { ...prev, [targetWorkspaceId]: Array.from(byPath.values()) };
      });
      setImportedWorkspaces((prev) => ({ ...prev, [targetWorkspaceId]: true }));
      if (combinedChars > MAX_FILE_CONTEXT_CHARS) {
        warnings.push(
          `Uploaded text exceeds ${MAX_FILE_CONTEXT_CHARS.toLocaleString()} characters; prompts will truncate excess context.`
        );
      }
    }

    if (warnings.length > 0) {
      setNotice({ kind: "warning", message: warnings.join(" ") });
    }
  };

  const maxOutputWidth = Math.max(
    MIN_OUTPUT_WIDTH,
    Math.min(MAX_OUTPUT_WIDTH_CAP, Math.round(viewportWidth * 0.5))
  );

  const resizeOutput = (clientX: number) => {
    const rect = outputWrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const raw = outputSide === "right" ? rect.right - clientX : clientX - rect.left;
    setOutputWidth(Math.min(maxOutputWidth, Math.max(MIN_OUTPUT_WIDTH, raw)));
  };

  const resizeOutputBy = (delta: number) => {
    const currentWidth = outputWidth ?? measuredOutputWidth;
    setOutputWidth(Math.min(maxOutputWidth, Math.max(MIN_OUTPUT_WIDTH, currentWidth + delta)));
  };

  const releaseResizePointer = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setIsResizing(false);
  };

  const outputPanelProps = {
    workspaceId: activeWorkspaceId,
    specialistResults,
    finalArtifact,
    isFinalReady,
    tokens,
    latencyMs,
    previousDrafts,
    openedFile,
    logs,
    pendingApprovalNodes,
    pendingToolApprovals,
    onAction: sendAction,
    live,
    isRunning,
    agentTimeline,
    health,
    connectionStatus,
    side: outputSide,
    onSwapSide: swapOutputSide,
  };

  const currentWorkspaceEntries = workspaceEntries[activeWorkspaceId] ?? [];
  const currentHasImports = Boolean(importedWorkspaces[activeWorkspaceId]);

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
      <div className="flex h-full min-h-0 flex-col pt-[64px] md:pt-[68px] lg:pt-[76px]">
        {/* Mobile/tablet controls strip for drawer and output panel */}
        <div className="mb-2 flex shrink-0 items-center gap-2 lg:hidden">
          <button
            type="button"
            onClick={() => setIsLeftDrawerMobileOpen(true)}
            aria-expanded={isLeftDrawerMobileOpen}
            aria-controls="mobile-left-drawer"
            className="flex items-center gap-1.5 rounded-lg border border-white/70 bg-white/75 px-2.5 py-1.5 text-xs font-medium text-gray-800 shadow-sm backdrop-blur md:hidden"
          >
            <Menu size={14} aria-hidden="true" />
            Menu
          </button>
          <button
            type="button"
            onClick={() => setIsOutputMobileOpen(true)}
            aria-expanded={isOutputMobileOpen}
            aria-controls="mobile-output-sheet"
            className="ml-auto flex items-center gap-1.5 rounded-lg border border-white/70 bg-white/75 px-2.5 py-1.5 text-xs font-medium text-gray-800 shadow-sm backdrop-blur"
          >
            <PanelRightOpen size={14} aria-hidden="true" />
            Output
            {pendingApprovalNodes.length > 0 && (
              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-[#92400e]">
                Approval
              </span>
            )}
          </button>
        </div>

        {/* Inline accessible notification banner */}
        {notice && (
          <div
            role="alert"
            className={`mb-2 flex shrink-0 items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
              notice.kind === "error"
                ? "border-red-300 bg-red-50/95 text-[#b91c1c]"
                : "border-amber-300 bg-amber-50/95 text-[#92400e]"
            }`}
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p className="min-w-0 flex-1 break-words font-medium">{notice.message}</p>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notification"
              className="shrink-0 rounded p-0.5 hover:bg-black/5"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {currentHasImports && (
          <div className="mb-2 flex shrink-0 items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50/80 px-3 py-1 text-[11px] text-violet-800">
            <span>Local files are attached in memory for this session and are not saved across reloads.</span>
          </div>
        )}

        <div className="flex min-h-0 flex-1 gap-0">
          {/* Desktop left drawer */}
          <div data-reveal="left" className="hidden min-h-0 shrink-0 md:block md:w-[210px] lg:w-[220px] xl:w-[235px]">
            <div className="glass-panel h-full w-full">
              <LeftDrawer
                workspaces={workspaces}
                activeWorkspaceId={activeWorkspaceId}
                onSelectWorkspace={handleSelectWorkspace}
                onNewWorkspace={() => setIsNameModalOpen(true)}
                onDeleteWorkspace={handleDeleteWorkspace}
                entries={currentWorkspaceEntries}
                onImportFiles={handleImportFiles}
                onDeploymentClick={handleDeploymentClick}
                onOpenFile={handleOpenFile}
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
              workspaceId={activeWorkspaceId}
              pendingApprovalNodes={pendingApprovalNodes}
              pendingToolApprovals={pendingToolApprovals}
              onRun={(prompt, rerunTarget) => {
                const files = workspaceEntries[activeWorkspaceId] || [];
                let fileContext = files
                  .filter((f) => f.content)
                  .map((f) => `--- ${f.path || f.name} ---\n${f.content}`)
                  .join("\n\n");

                if (fileContext.length > MAX_FILE_CONTEXT_CHARS) {
                  fileContext =
                    fileContext.slice(0, MAX_FILE_CONTEXT_CHARS) +
                    "\n\n[...file context truncated: uploaded files exceeded the size limit for this request...]";
                  setNotice({
                    kind: "warning",
                    message: `Attached file context was truncated to ${MAX_FILE_CONTEXT_CHARS.toLocaleString()} characters for this request.`,
                  });
                }

                return sendPrompt(
                  prompt,
                  fileContext,
                  rerunTarget ? "modifier" : "creator",
                  rerunTarget ?? ""
                );
              }}
            />
          </div>

          {/* Desktop output viewer (left or right) */}
          <div
            ref={outputWrapRef}
            data-reveal="right"
            className={`relative hidden min-h-0 shrink-0 bg-transparent lg:block ${
              isResizing ? "" : "transition-[width] duration-300 ease-in-out"
            }`}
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
                className={`absolute top-1/2 z-20 hidden -translate-y-1/2 border border-white/60 bg-white/80 px-2 py-3 text-[11px] font-medium text-gray-800 shadow-lg backdrop-blur-md transition hover:bg-white lg:flex ${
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
                  aria-valuemin={MIN_OUTPUT_WIDTH}
                  aria-valuemax={maxOutputWidth}
                  aria-valuenow={Math.min(maxOutputWidth, Math.max(MIN_OUTPUT_WIDTH, measuredOutputWidth))}
                  aria-valuetext={`${Math.round(measuredOutputWidth)} pixels`}
                  tabIndex={0}
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setIsResizing(true);
                    event.preventDefault();
                  }}
                  onPointerMove={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      resizeOutput(event.clientX);
                    }
                  }}
                  onPointerUp={releaseResizePointer}
                  onPointerCancel={releaseResizePointer}
                  onLostPointerCapture={() => setIsResizing(false)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      resizeOutputBy(outputSide === "right" ? 20 : -20);
                    }
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      resizeOutputBy(outputSide === "right" ? -20 : 20);
                    }
                  }}
                />
              )}

              <div
                ref={outputPanelHostRef}
                aria-hidden={!isOutputOpen}
                className="h-full w-full"
              >
                <OutputPanel
                  {...outputPanelProps}
                  isOpen={isOutputOpen}
                  onToggle={() => setIsOutputOpen((open) => !open)}
                  openDeploymentRequest={isDesktopLg ? deploymentRequest : 0}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile navigation slide-over (< md) */}
      {isLeftDrawerMobileOpen && (
        <div
          className="fixed inset-0 z-40 flex bg-slate-900/35 backdrop-blur-sm md:hidden"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsLeftDrawerMobileOpen(false);
          }}
        >
          <div
            id="mobile-left-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Workspace navigation"
            className="h-full w-[min(280px,85vw)] border-r border-white/60 bg-white/95 shadow-2xl backdrop-blur-md"
          >
            <LeftDrawer
              workspaces={workspaces}
              activeWorkspaceId={activeWorkspaceId}
              onSelectWorkspace={handleSelectWorkspace}
              onNewWorkspace={() => {
                setIsLeftDrawerMobileOpen(false);
                setIsNameModalOpen(true);
              }}
              onDeleteWorkspace={handleDeleteWorkspace}
              entries={currentWorkspaceEntries}
              onImportFiles={handleImportFiles}
              onDeploymentClick={handleDeploymentClick}
              onOpenFile={handleOpenFile}
              onCloseMobile={() => setIsLeftDrawerMobileOpen(false)}
            />
          </div>
        </div>
      )}

      {/* Mobile/tablet OutputPanel slide-over (< lg) */}
      {isOutputMobileOpen && !isDesktopLg && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-slate-900/35 backdrop-blur-sm lg:hidden"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsOutputMobileOpen(false);
          }}
        >
          <div
            id="mobile-output-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Output viewer"
            className="h-full w-[min(540px,95vw)] p-2 sm:p-3"
          >
            <OutputPanel
              {...outputPanelProps}
              isOpen={true}
              onToggle={() => setIsOutputMobileOpen(false)}
              openDeploymentRequest={!isDesktopLg ? deploymentRequest : 0}
            />
          </div>
        </div>
      )}

      <NewWorkspaceModal
        open={isNameModalOpen}
        defaultName={`Workspace ${workspaces.length + 1}`}
        onClose={() => setIsNameModalOpen(false)}
        onConfirm={handleCreateWorkspace}
      />
    </main>
  );
}