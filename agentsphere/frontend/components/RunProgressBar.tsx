"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, CircleStop, Hand, TriangleAlert, X } from "lucide-react";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";
import { agentLabel } from "@/lib/agents";
import { activeStep, formatDuration, prettyActivity, runProgress, type LiveRun } from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import { EASE, MOTION_OK, REDUCED, gsap, useGSAP } from "@/lib/motion";
import AnimatedNumber from "./AnimatedNumber";
import LiveDot from "./LiveDot";

interface RunProgressBarProps {
  live: LiveRun;
  executionPlan: ExecutionPlan;
  agentTimeline: AgentTimelineNode[];
  isRunning: boolean;
  isPaused: boolean;
  /** Names of the agents waiting for a decision. */
  waiting: string[];
  onAction: (action: "approve" | "deny") => void;
  onStop: () => void;
  onShowResult?: () => void;
}

const PHASES = {
  running: { text: "Running", tone: "text-status-running-fg", fill: "bg-status-running", Icon: null },
  paused: { text: "Your approval", tone: "text-status-pending-fg", fill: "bg-status-pending", Icon: Hand },
  completed: { text: "Completed", tone: "text-status-stable-fg", fill: "bg-status-stable", Icon: CheckCircle2 },
  cancelled: { text: "Stopped", tone: "text-ink-soft", fill: "bg-line-strong", Icon: CircleStop },
  error: { text: "Failed", tone: "text-status-error-fg", fill: "bg-status-error", Icon: TriangleAlert },
} as const;

/**
 * Floating status strip over the canvas: what the run is doing right now,
 * how far along the plan it is, how long it has taken, and the decision it
 * needs from you (approve, deny or stop). It stays up after the run ends
 * with the outcome until dismissed or the next run starts.
 */
export default function RunProgressBar({
  live,
  executionPlan,
  agentTimeline,
  isRunning,
  isPaused,
  waiting,
  onAction,
  onStop,
  onShowResult,
}: RunProgressBarProps) {
  const phase = isPaused ? "paused" : live.phase === "idle" && isRunning ? "running" : live.phase;
  // Dismissing hides this run's outcome; the next run (new start time) shows again.
  const runKey = live.startedAt ?? -1;
  const [dismissedKey, setDismissedKey] = useState<number | null>(null);
  const visible = phase !== "idle" && dismissedKey !== runKey;
  const ticking = phase === "running" || phase === "paused";
  const now = useNow(ticking && visible);

  const statuses = useMemo(
    () => Object.fromEntries(agentTimeline.map((n) => [n.id, n.status])),
    [agentTimeline]
  );
  const { done, total } = runProgress(executionPlan, statuses);
  const skipped = agentTimeline.filter((n) => n.status === "skipped").length;
  const runningIds = agentTimeline.filter((n) => n.status === "running").map((n) => n.id);
  const step = activeStep(live, runningIds);

  const elapsed =
    !ticking && live.elapsedMs !== undefined
      ? live.elapsedMs
      : live.startedAt
        ? Math.max(0, now - live.startedAt)
        : undefined;
  const ratio = phase === "completed" ? 1 : total > 0 ? done / total : 0;

  const rootRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const wasVisible = useRef(false);

  useGSAP(
    () => {
      const root = rootRef.current;
      const fill = fillRef.current;
      if (!root || !fill) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        if (!wasVisible.current) {
          gsap.set(fill, { scaleX: 0.02 });
          gsap.fromTo(root, { y: -14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.5, ease: EASE.out, clearProps: "transform,opacity" });
        }
        gsap.to(fill, { scaleX: Math.max(0.02, ratio), duration: 0.7, ease: EASE.out });
      });
      mm.add(REDUCED, () => {
        gsap.set(fill, { scaleX: Math.max(0.02, ratio) });
      });
      wasVisible.current = true;
    },
    { dependencies: [ratio, phase, visible], scope: rootRef }
  );

  useEffect(() => {
    if (!visible) wasVisible.current = false;
  }, [visible]);

  if (!visible) return null;

  const copy = PHASES[phase as keyof typeof PHASES] ?? PHASES.running;
  const Icon = copy.Icon;
  const doing =
    phase === "running"
      ? step.id
        ? `${agentLabel(step.id)}${step.others ? ` +${step.others}` : ""}: ${prettyActivity(step.activity) ?? "working"}`
        : "Planning the run"
      : phase === "paused"
        ? waiting.length > 0
          ? `Let ${waiting.join(" and ")} run?`
          : "Approve or deny the waiting step"
        : phase === "error"
          ? live.message ?? (live.failedNode ? `${agentLabel(live.failedNode)} failed` : "The run hit an error")
          : phase === "cancelled"
            ? "Finished steps were kept"
            : skipped > 0
              ? `${done - skipped} of ${total} steps finished, ${skipped} skipped`
              : `${done} of ${total} steps finished`;

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center">
      <div
        ref={rootRef}
        className="floating pointer-events-auto relative flex min-h-[46px] w-full max-w-[640px] items-center gap-3 overflow-hidden py-1.5 pl-3.5 pr-2"
      >
        <span className={`flex shrink-0 items-center gap-2 text-[13px] font-semibold ${copy.tone}`}>
          {Icon ? <Icon size={15} aria-hidden /> : <LiveDot size={9} />}
          {copy.text}
        </span>

        <span className="min-w-0 flex-1 truncate text-[13px] text-ink-soft" title={doing}>
          {doing}
        </span>
        {/* Announces each new phase once. The visible line changes several
            times a second, which a screen reader could never keep up with. */}
        <span role="status" aria-label={`Run ${phase}`} className="sr-only">
          {copy.text}
          {phase === "paused" || phase === "error" ? `. ${doing}` : ""}
        </span>

        {live.tokens ? (
          <span className="hidden shrink-0 font-mono text-meta tabular-nums text-ink-muted 2xl:inline" title="Tokens used">
            <AnimatedNumber value={live.tokens} /> tokens
          </span>
        ) : null}
        <span className="hidden shrink-0 font-mono text-meta tabular-nums text-ink-muted sm:inline" title="Steps finished">
          {Math.min(done, total)}/{total}
        </span>
        <span className="shrink-0 font-mono text-meta tabular-nums text-ink-soft max-sm:hidden" title="Elapsed">
          {formatDuration(elapsed)}
        </span>

        {phase === "running" ? (
          <button type="button" onClick={onStop} title="Finished steps are kept" className="btn btn-sm btn-danger-ghost">
            Stop
          </button>
        ) : phase === "paused" ? (
          <span className="flex shrink-0 gap-1.5">
            <button type="button" onClick={() => onAction("deny")} className="btn btn-sm btn-danger-ghost">
              Deny
            </button>
            <button type="button" onClick={() => onAction("approve")} className="btn btn-sm btn-approve">
              Approve
            </button>
          </span>
        ) : (
          <span className="flex shrink-0 items-center gap-1">
            {phase === "completed" && onShowResult && (
              <button type="button" onClick={onShowResult} className="btn btn-sm btn-primary">
                View result
              </button>
            )}
            <button type="button" onClick={() => setDismissedKey(runKey)} className="icon-btn" aria-label="Dismiss run status">
              <X size={15} aria-hidden />
            </button>
          </span>
        )}

        <div className="absolute inset-x-0 bottom-0 h-[3px] bg-surface-sunken" aria-hidden>
          <div ref={fillRef} className={`h-full origin-left transition-colors duration-300 ${copy.fill}`} />
        </div>
      </div>
    </div>
  );
}
