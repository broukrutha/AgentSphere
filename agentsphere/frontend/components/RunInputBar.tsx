"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Play, Loader2, Square, Waypoints } from "lucide-react";

interface RunInputBarProps {
  onRun: (prompt: string) => void;
  /** Shown as a Stop button while a run is in progress. */
  onStop?: () => void;
  isRunning: boolean;
  disabled: boolean;
}

// UPDATED (req #4): keep this in sync with the max-h-48 Tailwind class below so
// the JS-computed scrollHeight cap and the CSS cap agree exactly.
const MAX_HEIGHT_PX = 192; // 48 * 4px

export default function RunInputBar({ onRun, onStop, isRunning, disabled }: RunInputBarProps) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // NEW (req #4): Gemini-style auto-grow. Reset height to "auto" first so
  // scrollHeight reflects only the current content (not the previous taller
  // height), then grow up to MAX_HEIGHT_PX. Beyond that, max-h-48 +
  // overflow-y-auto on the element take over and it becomes scrollable.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [value]);

  const submit = () => {
    if (!value.trim() || isRunning || disabled) return;
    onRun(value);
    setValue("");
    // NEW: collapse back to one line immediately after sending, rather than
    // waiting for the next keystroke to trigger the resize effect.
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // UPDATED (req #4): Enter submits, Shift+Enter inserts a newline — same
    // behavior as before, now operating on a textarea that actually grows past
    // one row instead of staying pinned at rows={1}.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-4 z-20 flex items-end gap-2">
      <div className="glass-floating pointer-events-auto flex min-w-0 flex-1 items-end gap-2 p-2.5 md:p-3">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        rows={1}
        placeholder="Describe the objective for the agent core…"
        // UPDATED: max-h-48 (192px) + overflow-y-auto replaces the old fixed
        // max-h-28 cap; min-h-[42px] keeps the collapsed height matching the
        // Run Workflow button so the row doesn't jump on first render.
        className="max-h-48 min-h-[42px] flex-1 resize-none overflow-y-auto rounded-lg border border-border bg-white/25 px-3 py-2.5 text-[13px] text-gray-800 placeholder-gray-600 outline-none focus:border-accent/60 focus:ring-1 focus:ring-accent/40"
      />
      {/* Cosmetic only — routing strategy is fixed server-side today, this is
          a placeholder control matching the reference until the backend
          exposes real routing modes to switch between. */}
      <button
        type="button"
        title="Routing strategy"
        className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg border border-white/50 bg-white/20 px-2.5 text-[12px] text-gray-500 transition-colors hover:border-accent/40 hover:text-gray-700"
      >
        <Waypoints size={13} />
        Auto-Route
        <ChevronDown size={12} className="text-gray-500" />
      </button>
      {isRunning && onStop && (
        <button
          type="button"
          onClick={onStop}
          disabled={disabled}
          title="Stop the running workflow"
          className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg border border-status-error/40 bg-status-error/10 px-3 text-[13px] font-medium text-status-error transition-colors hover:bg-status-error/20 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Square size={13} />
          Stop
        </button>
      )}
      <button
        onClick={submit}
        disabled={isRunning || disabled || !value.trim()}
        className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-medium text-white transition-colors hover:bg-accent-soft disabled:cursor-not-allowed disabled:bg-accent/30 disabled:text-gray-500"
      >
        {isRunning ? (
          <Loader2 size={15} className="animate-spin" />
        ) : (
          <Play size={15} />
        )}
        Run Workflow
      </button>
      </div>
    </div>
  );
}