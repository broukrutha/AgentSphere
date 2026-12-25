"use client";

import { useEffect, useState } from "react";

// One shared interval drives every live timer on screen (node cards, the
// run bar), instead of one interval per component.
const listeners = new Set<(now: number) => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let visibilityBound = false;

function notify() {
  const now = Date.now();
  listeners.forEach((fn) => fn(now));
}

function startTimer() {
  if (timer) return;
  if (typeof document !== "undefined" && document.hidden) return;
  timer = setInterval(notify, 250);
}

function stopTimer() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

function handleVisibilityChange() {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    stopTimer();
  } else if (listeners.size > 0) {
    notify();
    startTimer();
  }
}

function subscribe(listener: (now: number) => void): () => void {
  listeners.add(listener);
  if (!visibilityBound && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityBound = true;
  }
  startTimer();

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTimer();
      if (visibilityBound && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        visibilityBound = false;
      }
    }
  };
}

/** Current time, refreshed four times a second while `active` and tab is visible. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return subscribe(setNow);
  }, [active]);
  return now;
}
