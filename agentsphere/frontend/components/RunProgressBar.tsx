"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, CircleStop, Hand, Square, TriangleAlert, X } from "lucide-react";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";
import { activeStep, formatDuration, prettyActivity, runProgress, type LiveRun } from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import { EASE, REDUCED, gsap, useGSAP } from "@/lib/motion";
import type { PendingToolInfo } from "./AgentGraphNode";
import AnimatedNumber from "./AnimatedNumber";

interface RunProgressBarProps {
  live: LiveRun;
  executionPlan: ExecutionPlan;
  agentTimeline: AgentTimelineNode[];
  isRunning: boolean;
  onStop: () => void | boolean;
  workspaceId?: string;
  connected?: boolean;
  pendingApprovalNodes?: string[];
  pendingToolApprovals?: Record<string, PendingToolInfo>;
  onApprove?: () => void | boolean;
  onDeny?: () => void | boolean;
}

const label = (id: string) =>
  id.split("__")[0].replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

const PHASE_COPY = {
  running: { text: "Running", tone: "text-[#5b21b6]", Icon: null },
  paused: { text: "Awaiting approval", tone: "text-[#92400e]", Icon: Hand },
  completed: { text: "Completed", tone: "text-[#047857]", Icon: CheckCircle2 },
  cancelled: { text: "Stopped", tone: "text-gray-700", Icon: CircleStop },
  error: { text: "Failed", tone: "text-[#b91c1c]", Icon: TriangleAlert },
} as const;

/**
 * Floating status strip over the canvas: what the run is doing right now,
 * how far along the plan it is, how long it has taken, and Stop / HITL actions.
 */
export default function RunProgressBar({
  live,
  executionPlan,
  agentTimeline,
  isRunning,
  onStop,
  workspaceId,
  connected = true,
  pendingApprovalNodes = [],
  pendingToolApprovals,
  onApprove,
  onDeny,
}: RunProgressBarProps) {
  const phase = live.phase === "idle" && isRunning ? "running" : live.phase;
  const runKey = `${workspaceId ?? "default"}:${live.startedAt ?? "nostart"}:${phase === "running" || phase === "paused" ? "active" : phase}`;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [actionPending, setActionPending] = useState(false);

  // Clear dismissal when workspace changes or a new run becomes active.
  useEffect(() => {
    setDismissedKey(null);
  }, [workspaceId]);

  useEffect(() => {
    if (phase === "running" || phase === "paused") {
      setDismissedKey(null);
    }
    if (phase !== "running") {
      setCancelling(false);
    }
    if (phase !== "paused") {
      setActionPending(false);
    }
  }, [phase]);

  const approvalKey = pendingApprovalNodes.join(",");
  useEffect(() => {
    setActionPending(false);
  }, [approvalKey]);

  const visible = phase !== "idle" && dismissedKey !== runKey;
  const ticking = phase === "running" || phase === "paused";
  const now = useNow(ticking && visible);

  const statuses = useMemo(
    () => Object.fromEntries(agentTimeline.map((n) => [n.id, n.status])),
    [agentTimeline]
  );
  const { done, total } = runProgress(executionPlan, statuses);
  const hasPlan = executionPlan.some((stage) => (Array.isArray(stage) ? stage.length > 0 : Boolean(stage)));
  const runningIds = agentTimeline.filter((n) => n.status === "running").map((n) => n.id);
  const step = activeStep(live, runningIds);

  const elapsed =
    !ticking && live.elapsedMs !== undefined
      ? live.elapsedMs
      : live.startedAt
        ? Math.max(0, now - live.startedAt)
        : undefined;
  const ratio = phase === "completed" ? 1 : hasPlan && total > 0 ? done / total : 0;

  const rootRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const wasVisible = useRef(false);

  useGSAP(
    () => {
      const root = rootRef.current;
      const fill = fillRef.current;
      if (!root || !fill) return;
      const reduced = typeof window === "undefined" || window.matchMedia(REDUCED).matches;
      if (reduced) {
        gsap.set(fill, { scaleX: Math.max(0.02, ratio) });
        wasVisible.current = true;
        return;
      }
      if (!wasVisible.current) {
        gsap.set(fill, { scaleX: 0.02 });
        gsap.fromTo(
          root,
          { y: -14, opacity: 0 },
          { y: 0, opacity: 1, duration: 0.5, ease: EASE.out, clearProps: "transform,opacity" }
        );
      }
      gsap.to(fill, { scaleX: Math.max(0.02, ratio), duration: 0.7, ease: EASE.out, overwrite: "auto" });
      if (phase === "completed") {
        gsap.fromTo(
          root,
          { boxShadow: "0 0 0 0 rgba(5,150,105,0.45)" },
          { boxShadow: "0 0 0 10px rgba(5,150,105,0)", duration: 0.9, ease: "power2.out", clearProps: "boxShadow" }
        );
      }
      wasVisible.current = true;
    },
    { dependencies: [ratio, phase, visible], scope: rootRef }
  );

  useEffect(() => {
    if (!visible) wasVisible.current = false;
  }, [visible]);

  if (!visible) return null;

  const copy = PHASE_COPY[phase as keyof typeof PHASE_COPY] ?? PHASE_COPY.running;
  const Icon = copy.Icon;
  const pendingNames = pendingApprovalNodes.map(label).join(", ");
  const firstTool = pendingApprovalNodes.map((n) => pendingToolApprovals?.[n]?.name).find(Boolean);
  const doing =
    phase === "running"
      ? step.id
        ? `${label(step.id)}${step.others ? ` +${step.others}` : ""} · ${prettyActivity(step.activity) ?? "working"}`
        : "Planning the run"
      : phase === "paused"
        ? firstTool
          ? `Approve tool "${firstTool}"${pendingNames ? ` (${pendingNames})` : ""}`
          : pendingNames
            ? `Approve or deny ${pendingNames} to continue`
            : "Approve or deny the waiting step to continue"
        : phase === "error"
          ? live.message ?? (live.failedNode ? `${label(live.failedNode)} failed` : "The run hit an error")
          : phase === "cancelled"
            ? "Finished steps were kept"
            : hasPlan
              ? `${done}/${total} steps finished`
              : "Run finished";

  const handleStopClick = () => {
    if (!connected || cancelling) return;
    setCancelling(true);
    const result = onStop();
    if (result === false) setCancelling(false);
  };

  const handleHitl = (action: "approve" | "deny") => {
    if (!connected || actionPending) return;
    const handler = action === "approve" ? onApprove : onDeny;
    if (!handler) return;
    setActionPending(true);
    const result = handler();
    if (result === false) setActionPending(false);
  };

  const targetAria = pendingNames || "waiting step";

  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-3 sm:px-4">
      <div
        ref={rootRef}
        className="glass-floating pointer-events-auto relative flex w-full max-w-[680px] flex-wrap items-center gap-x-3 gap-y-2 overflow-hidden px-3.5 py-2.5 sm:flex-nowrap"
      >
        <div role="status" aria-live="polite" className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={`flex shrink-0 items-center gap-1.5 text-[12px] font-semibold ${copy.tone}`}>
            {Icon ? (
              <Icon size={14} aria-hidden="true" />
            ) : (
              <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-violet-500/50 motion-reduce:animate-none" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-violet-700" />
              </span>
            )}
            {copy.text}
          </span>

          <span
            className={`min-w-0 flex-1 text-[12px] ${
              phase === "error" ? "break-words text-[#b91c1c]" : "truncate text-gray-700"
            }`}
            title={doing}
          >
            {doing}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2.5" aria-live="off">
          {hasPlan && (
            <span className="hidden font-mono text-[11px] tabular-nums text-gray-600 sm:inline" title="Steps finished">
              {Math.min(done, total)}/{total}
            </span>
          )}
          {live.tokens ? (
            <span className="hidden font-mono text-[11px] tabular-nums text-gray-600 md:inline" title="Tokens used">
              <AnimatedNumber value={live.tokens} /> tok
            </span>
          ) : null}
          <span className="font-mono text-[11px] tabular-nums text-gray-700" title="Elapsed">
            {formatDuration(elapsed)}
          </span>
        </div>

        {phase === "paused" && (onApprove || onDeny) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {onDeny && (
              <button
                type="button"
                disabled={!connected || actionPending}
                onClick={() => handleHitl("deny")}
                aria-label={`Deny ${targetAria}`}
                className="min-h-[26px] rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-[#b91c1c] transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Deny
              </button>
            )}
            {onApprove && (
              <button
                type="button"
                disabled={!connected || actionPending}
                onClick={() => handleHitl("approve")}
                aria-label={`Approve ${targetAria}`}
                className="min-h-[26px] rounded-md bg-emerald-700 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Approve
              </button>
            )}
          </div>
        )}

        {phase === "running" ? (
          <button
            type="button"
            onClick={handleStopClick}
            disabled={!connected || cancelling}
            className="flex shrink-0 items-center gap-1 rounded-md border border-red-300 bg-white/70 px-2 py-1 text-[11px] font-medium text-[#b91c1c] transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
            title="Stop the run (finished steps are kept)"
          >
            <Square size={9} className="fill-current" aria-hidden="true" />
            {cancelling ? "Stopping…" : "Stop"}
          </button>
        ) : phase !== "paused" ? (
          <button
            type="button"
            onClick={() => setDismissedKey(runKey)}
            className="shrink-0 rounded-md p-1 text-gray-600 transition-colors hover:bg-gray-900/5 hover:text-gray-900"
            aria-label="Dismiss run status"
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}

        <div className="absolute inset-x-0 bottom-0 h-[2px] bg-gray-900/[0.04]" aria-hidden="true">
          <div
            ref={fillRef}
            className={`h-full origin-left ${
              phase === "error"
                ? "bg-red-600"
                : phase === "cancelled"
                  ? "bg-gray-500"
                  : phase === "completed"
                    ? "bg-emerald-600"
                    : phase === "paused"
                      ? "bg-amber-600"
                      : "bg-gradient-to-r from-[#8b5cf6] to-[#7c3aed]"
            }`}
          />
        </div>
      </div>
    </div>
  );
}
