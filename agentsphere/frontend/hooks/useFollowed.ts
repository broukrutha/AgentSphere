"use client";

import { useState } from "react";

/**
 * Which of the agents working at once to show. It stays with one until that
 * one is done: agents in a parallel step write in turns, so showing whoever
 * wrote last would jump between them several times a second.
 */
export function useFollowed(running: string[], focus?: string): string | undefined {
  const [at, setAt] = useState<string>();
  const next = at && running.includes(at) ? at : focus && running.includes(focus) ? focus : (running[0] ?? at);
  if (next !== at) setAt(next);
  return next;
}
