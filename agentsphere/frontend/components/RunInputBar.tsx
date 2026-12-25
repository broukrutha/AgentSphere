"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Play, PencilLine, Waypoints, Square, Hand } from "lucide-react";

interface RunInputBarProps {
  /** rerunTarget set = modifier run: re-run only that agent, keep the other files. */
  onRun: (prompt: string, rerunTarget?: string) => void | boolean;
  /** Stops the run in flight (the server cancels it and keeps what finished). */
  onStop?: () => void | boolean;
  isRunning: boolean;
  /** Paused for approval: approve or deny instead of stopping. */
  isPaused?: boolean;
  disabled: boolean;
  /** Agents from the last finished run that can be refined on their own. */
  refineTargets?: string[];
  workspaceId?: string;
}

const agentLabel = (id: string) => id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// Keep this in sync with the max-h-48 Tailwind class below so
// the JS-computed scrollHeight cap and the CSS cap agree exactly.
const MAX_HEIGHT_PX = 192; // 48 * 4px

export default function RunInputBar({
  onRun,
  onStop,
  isRunning,
  isPaused = false,
  disabled,
  refineTargets = [],
  workspaceId,
}: RunInputBarProps) {
  const [value, setValue] = useState("");
  const [target, setTarget] = useState(""); // "" = Auto-Route (orchestrator plans)
  const [menuOpen, setMenuOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const targetsKey = refineTargets.join(",");

  const options = useMemo(
    () => [
      { id: "", title: "Auto-Route", hint: "Orchestrator plans a full run" },
      ...refineTargets.map((id) => ({
        id,
        title: `Refine ${agentLabel(id)}`,
        hint: "Re-run only this agent, keep other files",
      })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetsKey]
  );

  // Reset refine target on workspace switch.
  useEffect(() => {
    setTarget("");
    setMenuOpen(false);
  }, [workspaceId]);

  // Reset cancelling state once the run stops.
  useEffect(() => {
    if (!isRunning) setCancelling(false);
  }, [isRunning]);

  // Drop stale refine target when finished targets change or clear while idle.
  useEffect(() => {
    if (!target) return;
    if (!isRunning && refineTargets.length === 0) {
      setTarget("");
      return;
    }
    if (refineTargets.length > 0 && !refineTargets.includes(target)) {
      setTarget("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetsKey, isRunning]);

  useEffect(() => {
    if (!menuOpen) return;
    const raf = window.requestAnimationFrame(() => {
      const checkedIndex = options.findIndex((option) => option.id === target);
      itemRefs.current[checkedIndex >= 0 ? checkedIndex : 0]?.focus();
    });
    const close = (e: MouseEvent | globalThis.KeyboardEvent) => {
      if (e instanceof MouseEvent && menuContainerRef.current?.contains(e.target as Node)) return;
      if (e instanceof globalThis.KeyboardEvent) {
        if (e.key !== "Escape") return;
        e.preventDefault();
        setMenuOpen(false);
        triggerRef.current?.focus();
        return;
      }
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen, options, target]);

  // Gemini-style auto-grow. Reset height to "auto" first so
  // scrollHeight reflects only the current content (not the previous taller
  // height), then grow up to MAX_HEIGHT_PX.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [value]);

  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed || isRunning || disabled) return;
    const sent = onRun(trimmed, target || undefined);
    if (sent === false) return;
    setValue("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const count = options.length;
    if (count === 0) return;
    const currentIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      itemRefs.current[(currentIndex + 1) % count]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      itemRefs.current[(currentIndex - 1 + count) % count]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      itemRefs.current[count - 1]?.focus();
    } else if (e.key === "Tab") {
      setMenuOpen(false);
    }
  };

  const handleStopClick = () => {
    if (!onStop || disabled || cancelling) return;
    setCancelling(true);
    const result = onStop();
    if (result === false) setCancelling(false);
  };

  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-4 z-20 flex items-end gap-2">
      <div className="glass-floating pointer-events-auto flex min-w-0 flex-1 flex-wrap items-end gap-2 p-2.5 sm:flex-nowrap md:p-3">
        <textarea
          ref={textareaRef}
          aria-label="Objective prompt"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={1}
          placeholder={
            target
              ? `Describe what ${agentLabel(target)} should change…`
              : "Describe the objective for the agent core…"
          }
          className="max-h-48 min-h-[42px] w-full flex-1 basis-full resize-none overflow-y-auto rounded-lg border border-border bg-white/35 px-3 py-2.5 text-[13px] text-gray-900 placeholder-gray-600 outline-none focus:border-accent/60 focus:ring-1 focus:ring-accent/40 sm:w-auto sm:basis-0"
        />
        {/* Routing: Auto-Route lets the orchestrator plan a full run. Refine
            re-runs a single agent from the last run (backend "modifier" mode)
            and keeps every other generated file. */}
        <div ref={menuContainerRef} className="relative ml-auto shrink-0 sm:ml-0">
          <button
            ref={triggerRef}
            type="button"
            title={refineTargets.length ? "Choose how to route the next prompt" : "Finish a run to refine a single agent"}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className={`flex h-[42px] items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors ${
              target
                ? "border-violet-400 bg-violet-100 text-violet-700"
                : "border-white/60 bg-white/40 text-gray-700 hover:border-accent/40 hover:text-gray-900"
            }`}
          >
            {target ? <PencilLine size={13} aria-hidden="true" /> : <Waypoints size={13} aria-hidden="true" />}
            <span className="max-w-[9rem] truncate">{target ? `Refine · ${agentLabel(target)}` : "Auto-Route"}</span>
            <ChevronDown
              size={12}
              aria-hidden="true"
              className={`transition-transform ${menuOpen ? "rotate-180" : ""}`}
            />
          </button>
          {menuOpen && (
            <div className="absolute bottom-full right-0 mb-2 w-60 max-w-[calc(100vw-2rem)] origin-bottom-right animate-[menu-in_160ms_ease-out] rounded-xl border border-border bg-white/95 p-1.5 text-[12px] shadow-xl backdrop-blur">
              <div role="menu" aria-label="Prompt routing options" onKeyDown={handleMenuKeyDown}>
                {options.map((option, index) => (
                  <button
                    key={option.id || "auto"}
                    ref={(el) => {
                      itemRefs.current[index] = el;
                    }}
                    type="button"
                    role="menuitemradio"
                    aria-checked={target === option.id}
                    onClick={() => {
                      setTarget(option.id);
                      setMenuOpen(false);
                      textareaRef.current?.focus();
                    }}
                    className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-violet-50 focus:bg-violet-50 focus:outline-none"
                  >
                    <Check
                      size={13}
                      aria-hidden="true"
                      className={`mt-0.5 shrink-0 ${target === option.id ? "text-violet-700" : "invisible"}`}
                    />
                    <span>
                      <span className="block font-medium text-gray-900">{option.title}</span>
                      <span className="block text-[11px] text-gray-600">{option.hint}</span>
                    </span>
                  </button>
                ))}
              </div>
              {refineTargets.length === 0 && (
                <p className="mt-1 border-t border-gray-100 px-2.5 pb-1 pt-1.5 text-[11px] text-gray-600">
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
            className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-4 text-[13px] font-medium text-[#92400e]"
          >
            <Hand size={15} aria-hidden="true" />
            Awaiting approval
          </button>
        ) : isRunning && onStop ? (
          <button
            type="button"
            onClick={handleStopClick}
            disabled={disabled || cancelling}
            title="Stop the run (finished steps are kept)"
            className="group flex h-[42px] shrink-0 items-center gap-2 rounded-lg border border-red-300 bg-white/80 px-4 text-[13px] font-medium text-[#b91c1c] transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span className="relative flex h-4 w-4 items-center justify-center" aria-hidden="true">
              <span className="absolute inset-0 animate-spin rounded-full border-2 border-red-200 border-t-[#b91c1c] motion-reduce:animate-none" />
              <Square size={7} className="fill-current" />
            </span>
            {cancelling ? "Stopping…" : "Stop"}
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={isRunning || disabled || !value.trim()}
            className="flex h-[42px] shrink-0 items-center gap-1.5 rounded-lg bg-violet-700 px-4 text-[13px] font-medium text-white transition-colors hover:bg-violet-800 disabled:cursor-not-allowed disabled:bg-violet-200 disabled:text-gray-700"
          >
            <Play size={15} aria-hidden="true" />
            {target ? "Refine" : "Run Workflow"}
          </button>
        )}
      </div>
    </div>
  );
}