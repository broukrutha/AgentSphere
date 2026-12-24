"use client";

import { useRef } from "react";
import { Handle, Position } from "@xyflow/react";
import { Zap, Cpu, GitMerge, User, Globe2, Clock3, RotateCcw } from "lucide-react";
import type { NodeStatus } from "@/lib/types";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import { formatDuration } from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import ProviderBadge from "./ProviderBadge";

export interface AgentGraphNodeData {
  label: string;
  kind: "orchestrator" | "specialist" | "merger";
  status: NodeStatus;
  isFirst: boolean;
  isLast: boolean;
  // NEW (all optional, visual only — see types.ts AgentTimelineNode):
  codeName?: string;
  description?: string;
  progress?: number;
  owner?: string;
  /** False for a step paused only because a sibling in its step awaits approval. */
  gated?: boolean;
  onAction?: (action: "approve" | "deny") => void;
  // Live run details (from the socket's NODE_STREAM / NODE_ACTIVITY):
  activity?: string;
  model?: string;
  fellBack?: boolean;
  retries?: number;
  startedAt?: number;
  endedAt?: number;
  /** Last line the step is writing right now. */
  liveTail?: string;
  sourcesCount?: number;
  latencyMs?: number;
  searches?: { done: number; total: number };
  [key: string]: unknown;
}

// Derives a short code-name like "SYS-IN-01" from a node id when the backend
// doesn't send one explicitly. Purely cosmetic — never used as a key or id,
// and stable across re-renders since it's a pure function of the node id.
function deriveCodeName(id: string, kind: AgentGraphNodeData["kind"]): string {
  const prefix = kind === "orchestrator" ? "SYS-IN" : kind === "merger" ? "SYS-OUT" : "AG-DEV";
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return `${prefix}-${String((hash % 98) + 1).padStart(2, "0")}`;
}

const STATUS_RING: Record<NodeStatus, string> = {
  idle: "border-border",
  pending: "border-status-pending shadow-[0_0_0_3px_rgba(245,158,11,0.15)]",
  running: "border-status-running shadow-[0_0_0_4px_rgba(56,189,248,0.18)] animate-pulse-ring",
  completed: "border-status-stable shadow-[0_0_0_3px_rgba(16,185,129,0.18)]",
  error: "border-status-error shadow-[0_0_0_3px_rgba(239,68,68,0.18)]",
  cancelled: "border-gray-300 opacity-80",
};

// Status pill copy + color. "pending" is split into two visual states: a node
// with an `owner` set reads as awaiting human approval (matches the reference's
// amber approval card); without an owner it reads as queued, or as waiting
// when only a sibling in its parallel step is gated.
// This is a display-only distinction — the underlying NodeStatus value from
// the backend is untouched either way.
function getStatusPillProps(data: AgentGraphNodeData): { label: string; className: string } {
  if (data.status === "pending" && data.owner) {
    return { label: "NEEDS APPROVAL", className: "bg-status-pending/15 text-status-pending" };
  }
  switch (data.status) {
    case "idle":
      return { label: "IDLE", className: "bg-gray-900/5 text-gray-500" };
    case "pending":
      return data.gated === false
        ? { label: "WAITING", className: "bg-gray-900/5 text-gray-500" }
        : { label: "QUEUED", className: "bg-status-pending/15 text-status-pending" };
    case "running":
      return { label: "RUNNING", className: "bg-status-running/15 text-status-running" };
    case "completed":
      return { label: data.kind === "merger" ? "READY" : "STABLE", className: "bg-status-stable/15 text-status-stable" };
    case "error":
      return { label: "ERROR", className: "bg-status-error/15 text-status-error" };
    case "cancelled":
      return { label: "STOPPED", className: "bg-gray-900/5 text-gray-500" };
    default:
      return { label: String(data.status).toUpperCase(), className: "bg-gray-900/5 text-gray-500" };
  }
}

const STATUS_DOT: Record<NodeStatus, string> = {
  idle: "bg-gray-600",
  pending: "bg-status-pending",
  running: "bg-status-running animate-pulse-dot",
  completed: "bg-status-stable",
  error: "bg-status-error",
  cancelled: "bg-gray-400",
};

const KIND_ICON = {
  orchestrator: Zap,
  specialist: Cpu,
  merger: GitMerge,
} as const;

export default function AgentGraphNode({
  data,
  id,
}: {
  data: AgentGraphNodeData;
  id: string;
}) {
  const Icon = KIND_ICON[data.kind];
  const pill = getStatusPillProps(data);
  const codeName = data.codeName ?? deriveCodeName(id, data.kind);

  // Motion: spring in on first mount, then a short status-specific cue
  // (pop on success, shake on error, nudge when approval is needed). Only the
  // inner card is animated; React Flow owns the outer wrapper's transform.
  const cardRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);
  const prevStatus = useRef<NodeStatus>(data.status);

  useGSAP(
    () => {
      const el = cardRef.current;
      if (!el) return;
      const previous = prevStatus.current;
      prevStatus.current = data.status;

      gsap.matchMedia().add(MOTION_OK, () => {
        if (!entered.current) {
          gsap.fromTo(
            el,
            { opacity: 0, y: 16, scale: 0.94 },
            {
              opacity: 1,
              y: 0,
              scale: 1,
              duration: 0.6,
              ease: EASE.spring,
              clearProps: "transform,opacity",
              onComplete: () => {
                entered.current = true;
              },
            }
          );
          return;
        }
        if (previous === data.status) return;
        if (data.status === "completed") {
          gsap.fromTo(el, { scale: 1 }, { scale: 1.04, duration: 0.16, yoyo: true, repeat: 1, ease: "power2.out", clearProps: "transform" });
        } else if (data.status === "error") {
          gsap.fromTo(el, { x: 0 }, { keyframes: { x: [-6, 6, -4, 4, 0] }, duration: 0.45, ease: "power1.inOut", clearProps: "transform" });
        } else if (data.status === "pending" && data.owner) {
          gsap.fromTo(el, { y: 0 }, { y: -4, duration: 0.22, yoyo: true, repeat: 3, ease: "sine.inOut", clearProps: "transform" });
        }
      });
    },
    { dependencies: [data.status], scope: cardRef }
  );

  return (
    <div
      ref={cardRef}
      className={`node-card w-[240px] rounded-xl border px-4 py-3.5 transition-shadow duration-300 ${STATUS_RING[data.status]}`}
    >
      {!data.isFirst && (
        <Handle
          type="target"
          position={Position.Top}
          className="!h-2.5 !w-2.5 !border-2 !border-[#f5f6fa] !bg-accent"
        />
      )}

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent-soft">
            <Icon size={14} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[data.status]}`} />
              <span className="truncate font-mono text-[10px] text-gray-500">{codeName}</span>
            </div>
          </div>
        </div>
        <span className={`status-pill shrink-0 ${pill.className}`}>{pill.label}</span>
      </div>

      <p className="mt-2 truncate text-[13px] font-medium text-gray-800">{data.label}</p>
      {data.description && (
        <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-gray-500">
          {data.description}
        </p>
      )}

      {/* Status-aware footer */}
      {data.status === "running" && <RunningFooter data={data} />}

      {data.status === "completed" && (
        <div className="mt-3 space-y-1.5">
          <div className="node-progress-track">
            <div className="node-progress-fill !bg-status-stable" style={{ width: "100%" }} />
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <ProviderBadge model={data.model} fellBack={data.fellBack} compact className="min-w-0" />
            {data.sourcesCount ? (
              <span className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-gray-500" title="Web sources cited">
                <Globe2 size={10} />
                {data.sourcesCount}
              </span>
            ) : null}
            <span
              className="ml-auto shrink-0 font-mono text-[10px] text-status-stable"
              title={data.latencyMs ? `Model time ${formatDuration(data.latencyMs)}` : undefined}
            >
              {data.startedAt && data.endedAt
                ? formatDuration(data.endedAt - data.startedAt)
                : data.latencyMs
                  ? formatDuration(data.latencyMs)
                  : "done"}
            </span>
          </div>
        </div>
      )}

      {data.status === "pending" && data.owner && (
        <div className="mt-3 flex items-center justify-between border-t border-border pt-2.5">
          <div className="flex items-center gap-1.5 text-[10.5px] text-gray-500">
            <User size={11} />
            {data.owner}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              aria-label="Deny execution"
              title="Deny"
              onClick={() => data.onAction?.("deny")}
              className="rounded-md border border-status-error/40 bg-status-error/10 px-2 py-1 text-[10px] font-medium text-status-error transition-colors hover:bg-status-error/20"
            >
              Deny
            </button>
            <button
              aria-label="Approve execution"
              title="Approve"
              onClick={() => data.onAction?.("approve")}
              className="rounded-md bg-status-stable/90 px-2 py-1 text-[10px] font-medium text-canvas transition-colors hover:bg-status-stable"
            >
              Approve
            </button>
          </div>
        </div>
      )}

      {data.status === "error" && (
        <p className="mt-3 text-[10.5px] text-status-error">Failed — see system events</p>
      )}

      {data.status === "cancelled" && (
        <p className="mt-3 text-[10.5px] text-gray-500">Stopped before it finished</p>
      )}

      {data.status === "pending" && !data.owner && data.gated === false && (
        <p className="mt-3 text-[10.5px] text-gray-500">Waiting for the approval in this step</p>
      )}

      {!data.isLast && (
        <Handle
          type="source"
          position={Position.Bottom}
          className="!h-2.5 !w-2.5 !border-2 !border-[#f5f6fa] !bg-accent"
        />
      )}
    </div>
  );
}

// What a running step shows: what it is doing, for how long, on which model,
// and the words it is writing — so a long search never looks frozen.
function RunningFooter({ data }: { data: AgentGraphNodeData }) {
  const now = useNow(true);
  const elapsed = data.startedAt ? Math.max(0, now - data.startedAt) : undefined;
  const searches = data.searches;
  const activity =
    data.activity ?? (data.liveTail ? "Writing" : data.kind === "orchestrator" ? "Planning the run" : "Thinking");

  return (
    <div className="mt-3 space-y-1.5" aria-live="off">
      <div className="node-progress-track">
        {searches && searches.total > 0 ? (
          <div
            className="node-progress-fill"
            style={{ width: `${Math.max(8, Math.round((searches.done / searches.total) * 100))}%` }}
          />
        ) : (
          <div className="node-progress-indeterminate" />
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10px] text-status-running">
        <span className="min-w-0 truncate" title={activity}>
          {activity}
          {searches && searches.total > 0 ? ` · ${searches.done}/${searches.total}` : ""}
        </span>
        {data.retries ? (
          <span className="flex shrink-0 items-center gap-0.5 text-status-pending" title="Retried after a provider error">
            <RotateCcw size={9} />
            {data.retries}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-0.5 tabular-nums text-gray-500">
          <Clock3 size={9} />
          {formatDuration(elapsed)}
        </span>
      </div>
      {data.model && <ProviderBadge model={data.model} fellBack={data.fellBack} className="max-w-full" />}
      {data.liveTail ? (
        <p className="live-caret line-clamp-2 break-words font-mono text-[10px] leading-snug text-gray-600">
          {data.liveTail}
        </p>
      ) : (
        <div className="space-y-1 pt-0.5" aria-hidden>
          <div className="live-shimmer h-1.5 w-11/12" />
          <div className="live-shimmer h-1.5 w-2/3" />
        </div>
      )}
    </div>
  );
}
