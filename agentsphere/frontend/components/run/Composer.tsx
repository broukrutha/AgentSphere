"use client";

import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, Paperclip } from "lucide-react";
import { agentLabel } from "@/lib/agents";
import type { LlmHealth } from "@/lib/health";
import { getStage } from "@/lib/stage/store";
import type { ConnectionStatus } from "@/lib/types";

/** Text to put in the prompt box; a new object each time it is chosen. */
export interface PromptDraft {
  text: string;
}

const EXAMPLES = [
  {
    title: "Research a market",
    prompt:
      "Research the current market for AI note-taking apps. Compare the top five on price, features and positioning, cite sources, and recommend where a new product could stand out.",
  },
  {
    title: "Build a landing page",
    prompt:
      "Design and build a responsive landing page for a deploy-monitoring tool called Pulse, as a single HTML file. Then review it for accessibility and bugs.",
  },
  {
    title: "Make sense of data",
    prompt:
      "Analyze the attached data. Find the three most important trends, explain what is driving each one, and draft a short summary email for the team.",
  },
];

interface ComposerProps {
  /** Set while the workspace's saved state has not arrived. */
  waiting: boolean;
  /** `target` set: re-run only that agent and keep the other files. */
  onRun: (prompt: string, target?: string) => void;
  /** Agents of the finished run that can be changed on their own. */
  refineTargets: string[];
  draft?: PromptDraft;
  connection: ConnectionStatus;
  health: LlmHealth | null;
  fileCount: number;
  onAttach: (files: File[]) => void;
  onShowFiles: () => void;
  /** Goes back to the run this workspace already has. */
  onBack?: () => void;
}

/** The start screen: one question, one field. */
const Composer = forwardRef<HTMLElement, ComposerProps>(function Composer(
  { waiting, onRun, refineTargets, draft, connection, health, fileCount, onAttach, onShowFiles, onBack },
  ref
) {
  const [value, setValue] = useState(draft?.text ?? "");
  const [target, setTarget] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => form.current!);

  // A prompt was handed over (an example, or the one that failed): it is put
  // here to be edited, never sent unasked.
  useEffect(() => {
    if (!draft) return;
    setValue(draft.text);
    const el = field.current;
    el?.focus();
    requestAnimationFrame(() => el?.setSelectionRange(el.value.length, el.value.length));
  }, [draft]);

  // Grows with the text up to its max-height, then scrolls.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    // Empty: one row. scrollHeight would count a placeholder that wraps.
    el.style.height = value ? "auto" : "";
    if (value) el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const canRun = value.trim() !== "" && connection === "connected";
  const submit = () => {
    if (canRun) onRun(value.trim(), target || undefined);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter runs, Shift+Enter adds a line. While an input method (Japanese,
    // Chinese, Korean…) is composing, Enter only confirms the characters.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };
  const fill = (text: string) => {
    setValue(text);
    getStage()?.pulse(0.5);
    field.current?.focus();
  };

  const ready = health?.providers.filter((provider) => provider.configured).map((provider) => provider.name) ?? [];
  const missing = health && !health.ready;

  return (
    <main className="home-screen scene on-field" data-waiting={waiting}>
      {onBack && (
        <button type="button" onClick={onBack} className="chip absolute left-[var(--gut)] top-1.5">
          <ArrowLeft size={16} aria-hidden />
          Back to the last run
        </button>
      )}
      <form
        ref={form}
        autoComplete="off"
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <h1>
          <label htmlFor="prompt">{target ? `What should ${agentLabel(target)} change?` : "What should your agents work on?"}</label>
        </h1>
        <div className="prompt-bar" data-bar>
          <label className="prompt-tool focus-within:outline focus-within:outline-[3px] focus-within:outline-[var(--night)]" title="Add files for the agents to read">
            <Paperclip size={20} aria-hidden />
            <input
              type="file"
              multiple
              aria-label="Add files"
              className="absolute inset-0 cursor-pointer opacity-0 file:cursor-pointer"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                if (files.length > 0) onAttach(files);
                event.target.value = "";
              }}
            />
          </label>
          <textarea
            ref={field}
            id="prompt"
            rows={1}
            enterKeyHint="go"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              getStage()?.pulse(0.14);
            }}
            onKeyDown={onKeyDown}
            placeholder={connection === "connecting" ? "Connecting…" : "Describe the work"}
          />
          <button type="submit" disabled={!canRun} className="pill">
            Run
          </button>
        </div>

        {refineTargets.length > 0 ? (
          <div className="chips" role="group" aria-label="Which agents run">
            <button type="button" aria-pressed={target === ""} onClick={() => setTarget("")} className="chip">
              A full run
            </button>
            {refineTargets.map((id) => (
              <button key={id} type="button" aria-pressed={target === id} onClick={() => setTarget(id)} className="chip">
                Only {agentLabel(id)}
              </button>
            ))}
          </div>
        ) : (
          <div className="chips" role="group" aria-label="Examples">
            {EXAMPLES.map(({ title, prompt }) => (
              <button key={title} type="button" onClick={() => fill(prompt)} className="chip">
                {title}
              </button>
            ))}
          </div>
        )}
      </form>

      <p className="home-note mt-4 min-h-[22px] max-w-[70ch] text-center text-[14px] font-medium" role="status">
        {connection === "disconnected" ? (
          "The backend is not reachable. Start it, then reload this page."
        ) : missing ? (
          <>
            No model key yet. Put <code className="font-mono text-[13px]">GROQ_API_KEY</code> or{" "}
            <code className="font-mono text-[13px]">GEMINI_API_KEY</code> in{" "}
            <code className="font-mono text-[13px]">backend/.env</code> and restart the backend.
          </>
        ) : target ? (
          "The other files of the last run stay as they are."
        ) : fileCount > 0 ? (
          <button type="button" onClick={onShowFiles} className="underline underline-offset-4">
            Agents will read {fileCount} {fileCount === 1 ? "file" : "files"}
          </button>
        ) : ready.length > 0 ? (
          `${ready.join(" and ")} ${ready.length === 1 ? "is" : "are"} ready`
        ) : null}
      </p>
    </main>
  );
});

export default Composer;
