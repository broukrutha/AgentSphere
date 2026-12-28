"use client";

import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, ArrowUp, ArrowUpRight, Paperclip, WifiOff } from "lucide-react";
import AgentIcon from "@/components/AgentIcon";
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
    agent: "web_researcher",
    title: "Research a market",
    prompt:
      "Research the current market for AI note-taking apps. Compare the top five on price, features and positioning, cite sources, and recommend where a new product could stand out.",
  },
  {
    agent: "coder",
    title: "Build a landing page",
    prompt:
      "Design and build a responsive landing page for a deploy-monitoring tool called Pulse, as a single HTML file. Then review it for accessibility and bugs.",
  },
  {
    agent: "data_analyst",
    title: "Analyze data",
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
  onReconnect: () => void;
  health: LlmHealth | null;
  fileCount: number;
  selectedCount: number;
  overLimit: boolean;
  attaching: boolean;
  onAttach: (files: File[]) => void;
  onShowFiles: () => void;
  /** Goes back to the run this workspace already has. */
  onBack?: () => void;
}

/** The start screen: one question, one field. */
const Composer = forwardRef<HTMLElement, ComposerProps>(function Composer(
  { waiting, onRun, refineTargets, draft, connection, onReconnect, health, fileCount, selectedCount, overLimit, attaching, onAttach, onShowFiles, onBack },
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
    // Keep the minimum height even for a short prompt.
    el.style.height = value ? "auto" : "";
    if (value) el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const ready = health?.providers.filter((provider) => provider.configured).map((provider) => provider.name) ?? [];
  const missing = health?.ready === false;
  const canRun = !attaching && !overLimit && !waiting && value.trim() !== "" && connection === "connected" && !missing;
  const submit = () => {
    if (canRun) onRun(value.trim(), target || undefined);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter confirms the characters while an input method is composing.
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

  return (
    <main className="home-screen scene on-field" data-waiting={waiting}>
      {onBack && (
        <button type="button" onClick={onBack} className="back-to-run">
          <ArrowLeft size={16} aria-hidden />
          Last run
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
        <div className="home-intro">
          <h1>
            <label htmlFor="prompt">
              {target ? (
                <>What should <span>{agentLabel(target)}</span> change?</>
              ) : (
                <>What should your <span>agents</span> work on?</>
              )}
            </label>
          </h1>
          <p>
            {target
              ? "Only this agent will run again. Your other files will stay the same."
              : "Describe a goal and watch the right agents work together in real time."}
          </p>
        </div>

        <div className="prompt-bar" data-bar>
          <textarea
            ref={field}
            id="prompt"
            rows={2}
            enterKeyHint="go"
            aria-describedby="prompt-hint"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              getStage()?.pulse(0.14);
            }}
            onKeyDown={onKeyDown}
            placeholder={target ? "Describe the changes you want…" : "Describe your task or ask a question…"}
          />
          <div className="prompt-toolbar">
            <label className="prompt-tool" title="Add files for the agents to read">
              <Paperclip size={17} aria-hidden />
              <span>Attach files</span>
              <input
                type="file"
                multiple
                aria-label="Attach files"
                className="absolute inset-0 w-full cursor-pointer opacity-0 file:cursor-pointer"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  if (files.length > 0) onAttach(files);
                  event.target.value = "";
                }}
              />
            </label>
            {fileCount > 0 && (
              <button type="button" className="prompt-tool file-count" onClick={onShowFiles} aria-haspopup="dialog">
                <span className="sr-only">Manage files. Agents will read </span>
                {selectedCount === fileCount ? fileCount : `${selectedCount}/${fileCount}`} {fileCount === 1 ? "file" : "files"}
              </button>
            )}
            <span id="prompt-hint" className="prompt-hint">
              <span className="sr-only">Enter to run. </span>Shift + Enter for a new line
            </span>
            <button type="submit" disabled={!canRun} className="pill">
              Run <ArrowUp size={18} strokeWidth={2.4} aria-hidden />
            </button>
          </div>
        </div>

        {attaching ? (
          <p className="mt-3 text-sm text-ink-muted" role="status">Reading attachments…</p>
        ) : overLimit && (
          <p className="mt-3 text-sm font-medium text-status-error-fg" role="alert">
            The selected files exceed the 300,000 character limit.{" "}
            <button type="button" onClick={onShowFiles} className="underline underline-offset-2">Choose fewer files</button>
          </p>
        )}

        {refineTargets.length > 0 ? (
          <div className="chips" role="group" aria-label="Which agents run">
            <button type="button" aria-pressed={target === ""} onClick={() => setTarget("")} className="chip">
              Full run
            </button>
            {refineTargets.map((id) => (
              <button key={id} type="button" aria-pressed={target === id} onClick={() => setTarget(id)} className="chip">
                <AgentIcon id={id} size={16} />
                Only {agentLabel(id)}
              </button>
            ))}
          </div>
        ) : (
          <div className="prompt-examples" role="group" aria-label="Example prompts">
            {EXAMPLES.map(({ title, prompt, agent }) => (
              <button key={agent} type="button" onClick={() => fill(prompt)}>
                <AgentIcon id={agent} size={18} />
                {title}
                <ArrowUpRight size={15} aria-hidden />
              </button>
            ))}
          </div>
        )}

        <div className="home-note" role="status">
          {connection === "disconnected" ? (
            <>
              <WifiOff size={16} aria-hidden /> Backend offline
              <button type="button" onClick={onReconnect}>Reconnect</button>
            </>
          ) : connection === "connecting" || waiting ? (
            <><span className="connection-dot" aria-hidden /> Connecting to workspace…</>
          ) : missing ? (
            <p>
              Add <code>GROQ_API_KEY</code> or <code>GEMINI_API_KEY</code> to <code>backend/.env</code> and restart the backend.
            </p>
          ) : (
            <>
              <span className="connection-dot connected" aria-hidden />
              {ready.length ? `${ready.join(" and ")} ${ready.length === 1 ? "is" : "are"} ready` : "Workspace connected"}
            </>
          )}
        </div>
      </form>
    </main>
  );
});

export default Composer;
