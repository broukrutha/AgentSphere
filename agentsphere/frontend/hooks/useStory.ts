"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { baseAgentId } from "@/lib/agents";
import type { RunPhase } from "@/lib/liveRun";
import { answerAsk, buildStory, stepsOf, trackAsks, type Ask, type Decision, type StoryStep } from "@/lib/story";
import type { AgentTimelineNode, ConnectionStatus, ExecutionPlan } from "@/lib/types";

const ENDED: RunPhase[] = ["completed", "cancelled", "error"];

interface StoryInput {
  /** Names the run; a new key starts a new story. */
  runKey: string;
  timeline: AgentTimelineNode[];
  plan: ExecutionPlan;
  /** Nodes that were already there when this run started (refining keeps them). */
  earlier: ReadonlySet<string>;
  phase: RunPhase;
  isRunning: boolean;
  isFinalReady: boolean;
  connection: ConnectionStatus;
}

/** The run as beats for the stage, with the questions it asked on the way. */
export function useStory({ runKey, timeline, plan, earlier, phase, isRunning, isFinalReady, connection }: StoryInput) {
  const steps = useMemo(() => stepsOf(timeline, plan, earlier), [timeline, plan, earlier]);

  // Worked out while rendering, so no frame shows steps without their question.
  const [track, setTrack] = useState<{ key: string; steps: StoryStep[][]; asks: Ask[] }>({ key: runKey, steps: [], asks: [] });
  if (track.key !== runKey || track.steps !== steps) {
    const before = track.key === runKey ? track : { steps: [], asks: [] };
    setTrack({ key: runKey, steps, asks: trackAsks(before.asks, steps, before.steps) });
  }

  // A reopened run without a result was stopped, unless the socket says it is
  // still going. That message comes right after connecting.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (connection !== "connected") return;
    const timer = setTimeout(() => setSettled(true), 600);
    return () => {
      clearTimeout(timer);
      setSettled(false);
    };
  }, [connection, runKey]);

  const merging = timeline.some((node) => baseAgentId(node.id) === "merger" && !earlier.has(node.id) && node.status !== "idle");
  const quiet = phase === "idle" && !isRunning && timeline.length > 0;
  const finished = quiet && isFinalReady;
  // Between "send" and the first message, the phase is still the last run's.
  const current: RunPhase =
    isRunning && ENDED.includes(phase) ? "running" : quiet && !isFinalReady && settled ? "cancelled" : phase;

  const beats = useMemo(
    () => buildStory({ steps, asks: track.asks, merging, phase: current, finished }),
    [steps, track.asks, merging, current, finished]
  );

  const answer = useCallback((decision: Decision) => {
    setTrack((now) => ({ ...now, asks: answerAsk(now.asks, decision) }));
  }, []);

  return { beats, steps, answer };
}
