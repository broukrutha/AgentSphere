"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, CircleStop, Hand, Square, TriangleAlert, X } from "lucide-react";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";
import { activeStep, formatDuration, prettyActivity, runProgress, type LiveRun } from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import AnimatedNumber from "./AnimatedNumber";

interface RunProgressBarProps {
  live: LiveRun;
  executionPlan: ExecutionPlan;
  agentTimeline: AgentTimelineNode[];
  isRunning: boolean;
  onStop: () => void;
}

const label = (id: string) =>
  id.split("__")[0].replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

const PHASE_COPY = {
  running: { text: "Running", tone: "text-status-running", Icon: null },
  paused: { text: "Awaiting approval", tone: "text-status-pending", Icon: Hand },
  completed: { text: "Completed", tone: "text-status-stable", Icon: CheckCircle2 },
  cancelled: { text: "Stopped", tone: "text-gray-500", Icon: CircleStop },
  error: { text: "Failed", tone: "text-status-error", Icon: TriangleAlert },
} as const;

/**
 * Floating status strip over the canvas: what the run is doing right now,
 * how far along the plan it is, how long it has taken, and a Stop button.
 * It stays up after the run ends with the outcome until dismissed or the
 * next run starts.
 */
export default function RunProgressBar({
  live,
  executionPlan,
  agentTimeline,
  isRunning,
  onStop,
}: RunProgressBarProps) {
  const phase = live.phase === "idle" && isRunning ? "running" : live.phase;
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
        if (phase === "completed") {
          gsap.fromTo(root, { boxShadow: "0 0 0 0 rgba(16,185,129,0.45)" }, { boxShadow: "0 0 0 10px rgba(16,185,129,0)", duration: 0.9, ease: "power2.out", clearProps: "boxShadow" });
        }
      });
      mm.add("(prefers-reduced-motion: reduce)", () => {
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

  const copy = PHASE_COPY[phase as keyof typeof PHASE_COPY] ?? PHASE_COPY.running;
  const Icon = copy.Icon;
  const doing =
    phase === "running"
      ? step.id
        ? `${label(step.id)}${step.others ? ` +${step.others}` : ""} · ${prettyActivity(step.activity) ?? "working"}`
        : "Planning the run"
      : phase === "paused"
        ? "Approve or deny the waiting step to continue"
        : phase === "error"
          ? live.message ?? (live.failedNode ? `${label(live.failedNode)} failed` : "The run hit an error")
          : phase === "cancelled"
            ? "Finished steps were kept"
            : `${done}/${total} steps finished`;

  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-4">
      <div
        ref={rootRef}
        role="status"
        aria-live="polite"
        aria-label={`Run ${copy.text.toLowerCase()}`}
        className="glass-floating pointer-events-auto relative flex w-full max-w-[640px] items-center gap-3 overflow-hidden px-3.5 py-2.5"
      >
        <span className={`flex shrink-0 items-center gap-1.5 text-[12px] font-semibold ${copy.tone}`}>
          {Icon ? (
            <Icon size={14} />
          ) : (
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-running/50 motion-reduce:animate-none" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-status-running" />
            </span>
          )}
          {copy.text}
        </span>

        <span className="min-w-0 flex-1 truncate text-[12px] text-gray-600" title={doing}>
          {doing}
        </span>

        <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-gray-500 sm:inline" title="Steps finished">
          {Math.min(done, total)}/{total}
        </span>
        {live.tokens ? (
          <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-gray-500 md:inline" title="Tokens used">
            <AnimatedNumber value={live.tokens} /> tok
          </span>
        ) : null}
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-gray-700" title="Elapsed">
          {formatDuration(elapsed)}
        </span>

        {phase === "running" ? (
          <button
            type="button"
            onClick={onStop}
            className="flex shrink-0 items-center gap-1 rounded-md border border-status-error/35 px-2 py-1 text-[11px] font-medium text-status-error transition-colors hover:bg-status-error/10"
            title="Stop the run (finished steps are kept)"
          >
            <Square size={9} className="fill-current" />
            Stop
          </button>
        ) : phase !== "paused" ? (
          <button
            type="button"
            onClick={() => setDismissedKey(runKey)}
            className="shrink-0 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-900/5 hover:text-gray-600"
            aria-label="Dismiss run status"
          >
            <X size={13} />
          </button>
        ) : null}

        <div className="absolute inset-x-0 bottom-0 h-[2px] bg-gray-900/[0.04]" aria-hidden>
          <div
            ref={fillRef}
            className={`h-full origin-left ${
              phase === "error"
                ? "bg-status-error"
                : phase === "cancelled"
                  ? "bg-gray-400"
                  : phase === "completed"
                    ? "bg-status-stable"
                    : phase === "paused"
                      ? "bg-status-pending"
                      : "bg-gradient-to-r from-[#8b5cf6] to-[#7c3aed]"
            }`}
          />
        </div>
      </div>
    </div>
  );
}
