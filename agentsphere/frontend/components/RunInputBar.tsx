"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, Check, ChevronDown, Hand, PencilLine, Square, Waypoints } from "lucide-react";
import { agentLabel } from "@/lib/agents";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

/** Text to put in the prompt box; a new object each time it is chosen. */
export interface PromptDraft {
  text: string;
}

interface RunInputBarProps {
  /** rerunTarget set = modifier run: re-run only that agent, keep the other files. */
  onRun: (prompt: string, rerunTarget?: string) => void;
  /** Stops the run in flight (the server cancels it and keeps what finished). */
  onStop: () => void;
  isRunning: boolean;
  /** Paused for approval: approve or deny instead of stopping. */
  isPaused?: boolean;
  disabled: boolean;
  /** Agents from the last finished run that can be refined on their own. */
  refineTargets?: string[];
  draft?: PromptDraft;
}

const MAX_HEIGHT_PX = 192;

export default function RunInputBar({
  onRun,
  onStop,
  isRunning,
  isPaused = false,
  disabled,
  refineTargets = [],
  draft,
}: RunInputBarProps) {
  const [value, setValue] = useState("");
  const [target, setTarget] = useState(""); // "" = Auto-Route (orchestrator plans)
  const [menuOpen, setMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const targetsKey = refineTargets.join(",");

  // A new run replaces the agents that can be refined; drop a stale choice.
  // The list is empty while a run is in flight, so keep the choice until
  // the finished run says otherwise (lets you refine the same agent again).
  useEffect(() => {
    if (target && refineTargets.length > 0 && !refineTargets.includes(target)) setTarget("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetsKey]);

  // An example was picked: fill it in for editing, never send it unasked.
  useEffect(() => {
    if (!draft) return;
    setValue(draft.text);
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length));
  }, [draft]);

  useGSAP(
    () => {
      if (!draft) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(barRef.current, { y: 8 }, { y: 0, duration: 0.5, ease: EASE.spring, clearProps: "transform" });
      });
    },
    { dependencies: [draft], scope: barRef }
  );

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const onPointer = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    return () => document.removeEventListener("mousedown", onPointer);
  }, [menuOpen]);

  useGSAP(
    () => {
      if (!menuOpen) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from("[role=menu]", { y: 8, scale: 0.97, opacity: 0, duration: 0.25, ease: EASE.out, clearProps: "transform,opacity" });
      });
    },
    { dependencies: [menuOpen], scope: menuRef }
  );

  const onMenuKeyDown = (event: KeyboardEvent) => {
    if (!menuOpen) return;
    if (event.key === "Escape" || event.key === "Tab") {
      setMenuOpen(false);
      menuButtonRef.current?.focus();
      if (event.key === "Escape") event.preventDefault();
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitemradio]") ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + step + items.length) % items.length]?.focus();
  };

  // Grow with the text up to MAX_HEIGHT_PX, then scroll. Height is reset
  // first so scrollHeight reflects the current text, not the previous height.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [value]);

  const canRun = Boolean(value.trim()) && !isRunning && !disabled;

  const submit = () => {
    if (!canRun) return;
    onRun(value, target || undefined);
    setValue("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends, Shift+Enter adds a line. While an input method (Japanese,
    // Chinese, Korean…) is composing, Enter only confirms the characters.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const options = [
    { id: "", title: "Auto-Route", hint: "The orchestrator plans a full run" },
    ...refineTargets.map((id) => ({
      id,
      title: `Refine ${agentLabel(id)}`,
      hint: "Re-run only this agent, keep the other files",
    })),
  ];

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20">
      <div
        ref={barRef}
        className="floating pointer-events-auto mx-auto max-w-[760px] p-2 transition-colors focus-within:border-accent/70"
      >
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          aria-label={target ? `What ${agentLabel(target)} should change` : "What the agents should do"}
          placeholder={
            disabled
              ? "Connecting to the backend…"
              : target
                ? `Describe what ${agentLabel(target)} should change…`
                : "Describe what you want done…"
          }
          className="block max-h-48 min-h-[38px] w-full resize-none overflow-y-auto bg-transparent px-2 py-2 text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-muted focus-visible:outline-none"
        />
        <div className="flex items-center gap-2 pt-1">
          {/* Routing: Auto-Route lets the orchestrator plan a full run. Refine
              re-runs a single agent from the last run (backend "modifier" mode)
              and keeps every other generated file. */}
          <div ref={menuRef} className="relative" onKeyDown={onMenuKeyDown}>
            <button
              ref={menuButtonRef}
              type="button"
              title={refineTargets.length ? "Choose how to route the next prompt" : "Finish a run to refine a single agent"}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
              className={`btn btn-sm !font-medium ${target ? "border-accent/50 bg-accent-soft text-accent-fg" : "btn-ghost"}`}
            >
              {target ? <PencilLine size={13} aria-hidden /> : <Waypoints size={13} aria-hidden />}
              <span className="max-w-[11rem] truncate">{target ? `Refine ${agentLabel(target)}` : "Auto-Route"}</span>
              <ChevronDown size={13} aria-hidden className={`transition-transform ${menuOpen ? "rotate-180" : ""}`} />
            </button>
            {menuOpen && (
              <div role="menu" aria-label="Routing" className="floating absolute bottom-full left-0 mb-2 w-72 origin-bottom-left p-1.5">
                {options.map((option) => (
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
                    className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken focus-visible:bg-surface-sunken"
                  >
                    <Check size={14} aria-hidden className={`mt-0.5 shrink-0 ${target === option.id ? "text-accent-fg" : "invisible"}`} />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-ink">{option.title}</span>
                      <span className="block text-xs text-ink-muted">{option.hint}</span>
                    </span>
                  </button>
                ))}
                {refineTargets.length === 0 && (
                  <p className="border-t border-line px-2.5 pb-1.5 pt-2 text-xs text-ink-muted">
                    Finish a run to refine a single agent&apos;s output.
                  </p>
                )}
              </div>
            )}
          </div>

          <span className="hidden flex-1 truncate text-right text-meta text-ink-muted sm:block" aria-hidden>
            {canRun ? "Enter to run, Shift+Enter for a new line" : ""}
          </span>

          <div className="ml-auto sm:ml-0">
            {isRunning && isPaused ? (
              <span className="flex h-9 items-center gap-1.5 rounded-[9px] bg-status-pending-soft px-3 text-[13px] font-semibold text-status-pending-fg">
                <Hand size={15} aria-hidden />
                Awaiting approval
              </span>
            ) : isRunning ? (
              <button type="button" onClick={onStop} disabled={disabled} title="Finished steps are kept" className="btn btn-danger-ghost">
                <Square size={11} className="fill-current" aria-hidden />
                Stop run
              </button>
            ) : (
              <button type="button" onClick={submit} disabled={!canRun} className="btn btn-primary">
                {target ? "Refine" : "Run"}
                <ArrowUp size={15} aria-hidden />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
