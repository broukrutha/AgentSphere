"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Play, PencilLine, Waypoints, Square, Hand } from "lucide-react";

interface RunInputBarProps {
  /** rerunTarget set = modifier run: re-run only that agent, keep the other files. */
  onRun: (prompt: string, rerunTarget?: string) => void;
  /** Stops the run in flight (the server cancels it and keeps what finished). */
  onStop?: () => void;
  isRunning: boolean;
  /** Paused for approval: approve or deny instead of stopping. */
  isPaused?: boolean;
  disabled: boolean;
  /** Agents from the last finished run that can be refined on their own. */
  refineTargets?: string[];
}

const agentLabel = (id: string) => id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// UPDATED (req #4): keep this in sync with the max-h-48 Tailwind class below so
// the JS-computed scrollHeight cap and the CSS cap agree exactly.
const MAX_HEIGHT_PX = 192; // 48 * 4px

export default function RunInputBar({
  onRun,
  onStop,
  isRunning,
  isPaused = false,
  disabled,
  refineTargets = [],
}: RunInputBarProps) {
  const [value, setValue] = useState("");
  const [target, setTarget] = useState(""); // "" = Auto-Route (orchestrator plans)
  const [menuOpen, setMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const targetsKey = refineTargets.join(",");

  // A new run replaces the agents that can be refined; drop a stale choice.
  // The list is empty while a run is in flight, so keep the choice until
  // the finished run says otherwise (lets you refine the same agent again).
  useEffect(() => {
    if (target && refineTargets.length > 0 && !refineTargets.includes(target)) setTarget("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetsKey]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent | globalThis.KeyboardEvent) => {
      if (e instanceof MouseEvent && menuRef.current?.contains(e.target as Node)) return;
      if (e instanceof globalThis.KeyboardEvent && e.key !== "Escape") return;
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen]);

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
    onRun(value, target || undefined);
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
      <div className="glass-floating pointer-events-auto flex min-w-0 flex-1 flex-wrap items-end gap-2 p-2.5 sm:flex-nowrap md:p-3">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        rows={1}
        placeholder={
          target
            ? `Describe what ${agentLabel(target)} should change…`
            : "Describe the objective for the agent core…"
        }
        // UPDATED: max-h-48 (192px) + overflow-y-auto replaces the old fixed
        // max-h-28 cap; min-h-[42px] keeps the collapsed height matching the
        // Run Workflow button so the row doesn't jump on first render.
        className="max-h-48 min-h-[42px] w-full flex-1 basis-full resize-none sm:w-auto sm:basis-0 overflow-y-auto rounded-lg border border-border bg-white/25 px-3 py-2.5 text-[13px] text-gray-800 placeholder-gray-600 outline-none focus:border-accent/60 focus:ring-1 focus:ring-accent/40"
      />
      {/* Routing: Auto-Route lets the orchestrator plan a full run. Refine
          re-runs a single agent from the last run (backend "modifier" mode)
          and keeps every other generated file. */}
      <div ref={menuRef} className="relative ml-auto shrink-0 sm:ml-0">
        <button
          type="button"
          title={refineTargets.length ? "Choose how to route the next prompt" : "Finish a run to refine a single agent"}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          className={`flex h-[42px] items-center gap-1.5 rounded-lg border px-2.5 text-[12px] transition-colors ${
            target
              ? "border-accent/50 bg-accent/10 text-accent"
              : "border-white/50 bg-white/20 text-gray-500 hover:border-accent/40 hover:text-gray-700"
          }`}
        >
          {target ? <PencilLine size={13} /> : <Waypoints size={13} />}
          <span className="max-w-[9rem] truncate">{target ? `Refine · ${agentLabel(target)}` : "Auto-Route"}</span>
          <ChevronDown size={12} className={`transition-transform ${menuOpen ? "rotate-180" : ""}`} />
        </button>
        {menuOpen && (
          <div
            role="menu"
            className="absolute bottom-full right-0 mb-2 w-60 origin-bottom-right animate-[menu-in_160ms_ease-out] rounded-xl border border-border bg-white/95 p-1.5 text-[12px] shadow-xl backdrop-blur"
          >
            {[{ id: "", title: "Auto-Route", hint: "Orchestrator plans a full run" },
              ...refineTargets.map((id) => ({ id, title: `Refine ${agentLabel(id)}`, hint: "Re-run only this agent, keep other files" }))
            ].map((option) => (
              <button
                key={option.id || "auto"}
                type="button"
                role="menuitemradio"
                aria-checked={target === option.id}
                onClick={() => {
                  setTarget(option.id);
                  setMenuOpen(false);
                  textareaRef.current?.focus();
                }}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent/10"
              >
                <Check size={13} className={`mt-0.5 shrink-0 ${target === option.id ? "text-accent" : "invisible"}`} />
                <span>
                  <span className="block font-medium text-gray-800">{option.title}</span>
                  <span className="block text-[11px] text-gray-500">{option.hint}</span>
                </span>
              </button>
            ))}
            {refineTargets.length === 0 && (
              <p className="px-2.5 pb-1.5 pt-1 text-[11px] text-gray-500">
                Finish a run to refine a single agent&apos;s output.
              </p>
            )}
          </div>
        )}
      </div>
      {isRunning && isPaused ? (
        <button
          type="button"
          disabled
          title="Approve or deny the waiting step to continue"
          className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg border border-status-pending/40 bg-status-pending/10 px-4 text-[13px] font-medium text-status-pending"
        >
          <Hand size={15} />
          Awaiting approval
        </button>
      ) : isRunning && onStop ? (
        <button
          type="button"
          onClick={onStop}
          disabled={disabled}
          title="Stop the run (finished steps are kept)"
          className="group flex h-[42px] shrink-0 items-center gap-2 rounded-lg border border-status-error/40 bg-white/60 px-4 text-[13px] font-medium text-status-error transition-colors hover:bg-status-error/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className="relative flex h-4 w-4 items-center justify-center">
            <span className="absolute inset-0 animate-spin rounded-full border-2 border-status-error/25 border-t-status-error motion-reduce:animate-none" />
            <Square size={7} className="fill-current" />
          </span>
          Stop
        </button>
      ) : (
        <button
          type="button"
          onClick={submit}
          disabled={isRunning || disabled || !value.trim()}
          className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-medium text-white transition-colors hover:bg-accent-soft disabled:cursor-not-allowed disabled:bg-accent/30 disabled:text-gray-500"
        >
          <Play size={15} />
          {target ? "Refine" : "Run Workflow"}
        </button>
      )}
      </div>
    </div>
  );
}