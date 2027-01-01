"use client";

import { useCallback, useMemo, useState } from "react";
import { baseAgentId } from "@/lib/agents";
import type { Session } from "@/lib/session";
import { answerAsk, buildStory, stepsOf, trackAsks, type Ask, type Decision, type StoryStep } from "@/lib/story";

/** The run as steps in the timeline, with the questions it asked on the way. */
export function useStory(runKey: string, { timeline, plan, earlier, live, approvalId }: Session) {
  const steps = useMemo(() => stepsOf(timeline, plan, earlier), [timeline, plan, earlier]);

  // Worked out while rendering, so no frame shows steps without their question.
  const [track, setTrack] = useState<{ key: string; steps: StoryStep[][]; asks: Ask[]; approvalId?: string }>({ key: runKey, steps: [], asks: [] });
  if (track.key !== runKey || track.steps !== steps || track.approvalId !== approvalId) {
    const before = track.key === runKey ? track : { steps: [], asks: [] };
    setTrack({ key: runKey, steps, approvalId, asks: trackAsks(before.asks, steps, before.steps, approvalId) });
  }

  const merging = timeline.some((node) => baseAgentId(node.id) === "merger" && !earlier.has(node.id) && node.status !== "idle");
  const beats = useMemo(
    () => buildStory({ steps, asks: track.asks, merging, phase: live.phase }),
    [steps, track.asks, merging, live.phase]
  );

  const answer = useCallback((decision: Decision) => {
    setTrack((now) => ({ ...now, asks: answerAsk(now.asks, decision) }));
  }, []);

  return { beats, steps, answer };
}
