"use client";

import { memo, useRef } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { Clock3, Globe2, RotateCcw } from "lucide-react";
import type { NodeStatus } from "@/lib/types";
import { agentRole } from "@/lib/agents";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motionGraph";
import { formatDuration } from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import AgentIcon from "./AgentIcon";
import ProviderBadge from "./ProviderBadge";

// Flat values only: unchanged data keeps a node from re-rendering (see
// reconcileNodes), and that comparison is shallow.
export type AgentGraphNodeData = {
  label: string;
  kind: "orchestrator" | "specialist" | "merger";
  status: NodeStatus;
  depth: number;
  isFirst: boolean;
  isLast: boolean;
  /** Set when this step itself waits for a human decision. */
  needsApproval: boolean;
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
  searchesDone?: number;
  searchesTotal?: number;
};

export type AgentNode = Node<AgentGraphNodeData, "agentNode">;

function statusPill(data: AgentGraphNodeData): { label: string; tone: string } {
  switch (data.status) {
    case "running":
      return { label: "Running", tone: "running" };
    case "completed":
      return { label: data.kind === "merger" ? "Ready" : "Done", tone: "success" };
    case "error":
      return { label: "Failed", tone: "error" };
    case "cancelled":
      return { label: "Stopped", tone: "idle" };
    case "skipped":
      return { label: "Skipped", tone: "idle" };
    case "pending":
      if (data.needsApproval) return { label: "Needs approval", tone: "warning" };
      return { label: data.gated === false ? "Waiting" : "Starting", tone: "idle" };
    default:
      return { label: "Planned", tone: "idle" };
  }
}

const ICON_TONE: Record<NodeStatus, string> = {
  idle: "bg-surface-sunken text-ink-muted",
  pending: "bg-status-pending-soft text-status-pending-fg",
  running: "bg-accent text-white",
  completed: "bg-status-stable-soft text-status-stable-fg",
  error: "bg-status-error-soft text-status-error-fg",
  cancelled: "bg-surface-sunken text-ink-muted",
  skipped: "bg-surface-sunken text-ink-muted",
};

function AgentGraphNode({ data, id }: NodeProps<AgentNode>) {
  const pill = statusPill(data);
  const took = data.startedAt && data.endedAt ? data.endedAt - data.startedAt : data.latencyMs || undefined;

  // Motion: the plan unfolds row by row on first mount; afterwards each change
  // of status gets a short cue (settle on success, shake on error, nudge when
  // approval is needed) and its label decodes into the new word. Only the card
  // moves: React Flow owns its wrapper's transform, and it measures the
  // handles while the card is still entering, so those must hold still.
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const entrance = useRef<gsap.core.Tween | null>(null);
  const shownStatus = useRef<string | null>(null);
  const statusKey = `${data.status}${data.needsApproval ? "-approval" : ""}`;

  useGSAP(
    () => {
      const card = cardRef.current;
      if (!card) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        const delay = Math.min(data.depth, 6) * 0.07;
        entrance.current = gsap.from(card, {
          opacity: 0,
          y: 18,
          scale: 0.95,
          duration: 0.55,
          delay,
          ease: EASE.spring,
          clearProps: "transform,opacity",
        });
        gsap.from(".react-flow__handle", { opacity: 0, duration: 0.3, delay: delay + 0.25, clearProps: "opacity" });
      });
    },
    { scope: rootRef }
  );

  useGSAP(
    () => {
      const card = cardRef.current;
      const previous = shownStatus.current;
      shownStatus.current = statusKey;
      if (!card || previous === null || previous === statusKey) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.to(pillRef.current, {
          duration: 0.45,
          ease: "none",
          scrambleText: { text: pill.label, chars: "lowerCase", speed: 0.6 },
        });
        // A card still entering keeps its entrance; restarting it would flash.
        if (entrance.current?.isActive()) return;
        if (data.status === "completed") {
          gsap.fromTo(card, { scale: 1.035 }, { scale: 1, duration: 0.5, ease: EASE.out, clearProps: "transform" });
        } else if (data.status === "error") {
          gsap.to(card, { keyframes: { x: [0, -6, 6, -4, 4, 0] }, duration: 0.45, ease: "power1.inOut", clearProps: "transform" });
        } else if (data.needsApproval) {
          gsap.to(card, { keyframes: { y: [0, -5, 0, -3, 0] }, duration: 0.8, ease: "sine.inOut", clearProps: "transform" });
        }
      });
    },
    { dependencies: [statusKey], scope: rootRef }
  );

  return (
    <div ref={rootRef} className="relative w-[248px]">
      <div ref={cardRef} data-status={data.status} data-gated={data.needsApproval} className="node-card p-3.5">
        <div className="flex items-start gap-2.5">
          <div data-tile className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] transition-colors duration-300 ${ICON_TONE[data.status]}`}>
            <AgentIcon id={id} size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 truncate text-[13px] font-semibold leading-5 text-ink" title={data.label}>
                {data.label}
              </p>
              <span className={`status-pill status-pill--${pill.tone} shrink-0`}>
                <span ref={pillRef}>{pill.label}</span>
              </span>
            </div>
            <p className="truncate text-meta text-ink-muted">{agentRole(id)}</p>
          </div>
        </div>

        {data.status === "running" && <RunningFooter data={data} />}

        {data.status === "completed" && (data.model || took !== undefined) && (
          <div className="mt-3 flex min-w-0 items-center gap-2 border-t border-line pt-2.5">
            <ProviderBadge model={data.model} fellBack={data.fellBack} compact className="min-w-0" />
            {data.sourcesCount ? (
              <span className="flex shrink-0 items-center gap-1 text-meta text-ink-muted" title="Web sources cited">
                <Globe2 size={11} aria-hidden />
                {data.sourcesCount} sources
              </span>
            ) : null}
            {took !== undefined && (
              <span
                className="ml-auto shrink-0 font-mono text-meta tabular-nums text-ink-soft"
                title={data.latencyMs ? `Model time ${formatDuration(data.latencyMs)}` : undefined}
              >
                {formatDuration(took)}
              </span>
            )}
          </div>
        )}

        {data.needsApproval && (
          <div className="nodrag nopan mt-3 grid grid-cols-2 gap-2 border-t border-line pt-3">
            <button type="button" onClick={() => data.onAction?.("deny")} aria-label={`Deny ${data.label}`} className="btn btn-sm btn-danger-ghost">
              Deny
            </button>
            <button type="button" onClick={() => data.onAction?.("approve")} aria-label={`Approve ${data.label}`} className="btn btn-sm btn-approve">
              Approve
            </button>
          </div>
        )}

        {data.status === "error" && <Note tone="text-status-error-fg">Failed. System events say why.</Note>}
        {data.status === "cancelled" && <Note>Stopped before it finished</Note>}
        {data.status === "skipped" && <Note>You denied this step</Note>}
        {data.status === "pending" && data.gated === false && <Note>Waiting for the approval in this step</Note>}
      </div>
      {!data.isFirst && <Handle type="target" position={Position.Top} />}
      {!data.isLast && <Handle type="source" position={Position.Bottom} />}
    </div>
  );
}

function Note({ children, tone = "text-ink-muted" }: { children: string; tone?: string }) {
  return <p className={`mt-2.5 text-meta ${tone}`}>{children}</p>;
}

// What a running step shows: what it is doing, for how long, on which model,
// and the words it is writing — so a long search never looks frozen.
function RunningFooter({ data }: { data: AgentGraphNodeData }) {
  const now = useNow(true);
  const elapsed = data.startedAt ? Math.max(0, now - data.startedAt) : undefined;
  const { searchesDone = 0, searchesTotal = 0 } = data;
  const activity =
    data.activity ?? (data.liveTail ? "Writing" : data.kind === "orchestrator" ? "Planning the run" : "Thinking");

  return (
    <div className="mt-3 space-y-2">
      <div className="progress-track">
        {searchesTotal > 0 ? (
          <div className="progress-fill" style={{ transform: `scaleX(${Math.max(0.08, searchesDone / searchesTotal)})` }} />
        ) : (
          <div className="progress-indeterminate" />
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-meta text-status-running-fg">
        <span className="min-w-0 truncate" title={activity}>
          {activity}
          {searchesTotal > 0 ? ` · ${searchesDone}/${searchesTotal}` : ""}
        </span>
        {data.retries ? (
          <span className="flex shrink-0 items-center gap-0.5 text-status-pending-fg" title="Retried after a provider error">
            <RotateCcw size={10} aria-hidden />
            {data.retries}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1 font-mono tabular-nums text-ink-muted">
          <Clock3 size={10} aria-hidden />
          {formatDuration(elapsed)}
        </span>
      </div>
      {data.liveTail ? (
        <p className="live-caret line-clamp-2 min-h-[32px] break-words font-mono text-meta text-ink-soft">{data.liveTail}</p>
      ) : (
        <div className="min-h-[32px] space-y-1.5 pt-1" aria-hidden>
          <div className="skeleton h-1.5 w-11/12" />
          <div className="skeleton h-1.5 w-2/3" />
        </div>
      )}
      <ProviderBadge model={data.model} fellBack={data.fellBack} className="max-w-full" />
    </div>
  );
}

export default memo(AgentGraphNode);
