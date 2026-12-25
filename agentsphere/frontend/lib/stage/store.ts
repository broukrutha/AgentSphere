// What the rest of the app knows about the stage. The stage itself (WebGL,
// timelines) loads after the page; this file is all that React code imports.
import { useSyncExternalStore } from "react";
import type { Stage } from "@/lib/stage/stage";

/** Which colour field is showing, and so which colours sit on top of it. */
export type Act = "home" | "run" | "ask" | "done" | "agents" | "page";

export interface StageView {
  /** Null until the stage has loaded. */
  act: Act | null;
  /** The beat of the run under the playhead; -1 before a run is on stage. */
  beat: number;
  /** The playhead is where the run is right now. */
  live: boolean;
  /** The playhead is heading there, or already there. */
  following: boolean;
  playing: boolean;
  /** The points have landed and the real result can take over. */
  revealed: boolean;
}

export const OFFSTAGE: StageView = { act: null, beat: -1, live: true, following: true, playing: true, revealed: false };

let view = OFFSTAGE;
let current: Stage | null = null;
const listeners = new Set<() => void>();
const waiting = new Set<(stage: Stage) => void>();

export function setView(patch: Partial<StageView>): void {
  if ((Object.keys(patch) as (keyof StageView)[]).every((key) => view[key] === patch[key])) return;
  view = { ...view, ...patch };
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useStageView<Value>(select: (view: StageView) => Value): Value {
  return useSyncExternalStore(subscribe, () => select(view), () => select(OFFSTAGE));
}

export function provideStage(stage: Stage | null): void {
  current = stage;
  if (!stage) {
    setView(OFFSTAGE);
    return;
  }
  waiting.forEach((then) => then(stage));
  waiting.clear();
}

/** Runs `then` with the stage now, or as soon as it has loaded. */
export function withStage(then: (stage: Stage) => void): () => void {
  if (current) then(current);
  else waiting.add(then);
  return () => void waiting.delete(then);
}

export const getStage = (): Stage | null => current;

// --- Still particles -------------------------------------------------------
// The particles never stop drifting on their own, so there is a way to stop
// them besides the system's "reduce motion" setting.
const CALM_KEY = "agentsphere_still";
const CALM_EVENT = "agentsphere:still";

export function isCalm(): boolean {
  try {
    return localStorage.getItem(CALM_KEY) === "1";
  } catch {
    return false;
  }
}

export function setCalm(calm: boolean): void {
  try {
    localStorage.setItem(CALM_KEY, calm ? "1" : "0");
  } catch {
    /* storage blocked: nothing to remember */
  }
  window.dispatchEvent(new Event(CALM_EVENT));
}

export function onCalm(listener: () => void): () => void {
  window.addEventListener(CALM_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CALM_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}
