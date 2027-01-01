"use client";

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowUp, Paperclip, WifiOff } from "lucide-react";
import Logo from "@/components/Logo";
import AgentIcon from "@/components/AgentIcon";
import { agentLabel } from "@/lib/agents";
import type { LlmHealth } from "@/lib/health";
import type { ConnectionStatus } from "@/lib/types";
import type { PromptDraft } from "@/lib/promptDraft";

const EXAMPLES = [
  {
    agent: "web_researcher",
    title: "Research",
    prompt: "Compare five AI note-taking apps on pricing and features. Cite each source and identify a gap a new product could fill.",
  },
  {
    agent: "designer_architect",
    title: "Design",
    prompt: "Design a mobile booking flow for a climbing gym, from choosing a session to confirming a reservation. Include empty and error states.",
  },
  {
    agent: "coder",
    title: "Code",
    prompt: "Build a responsive portfolio in a single HTML file. Include a project gallery, a contact section and a dark theme. Check keyboard navigation.",
  },
  {
    agent: "data_analyst",
    title: "Analyze",
    prompt: "Find the three most important trends in the attached data. Show the calculations and summarize what the team should investigate next.",
  },
];

interface ComposerProps {
  workspacePicker: ReactNode;
  history: ReactNode;
  /** Set while the workspace's saved state has not arrived. */
  waiting: boolean;
  /** `target` set: re-run only that agent and keep the other files. */
  onRun: (prompt: string, target?: string) => void;
  /** Agents of the finished run that can be changed on their own. */
  refineTargets: string[];
  draft?: PromptDraft;
  restored: boolean;
  onDraft: (next: PromptDraft) => void;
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

export default function Composer({
  workspacePicker, history, waiting, onRun, refineTargets, draft, restored, onDraft, connection, onReconnect,
  health, fileCount, selectedCount, overLimit, attaching, onAttach, onShowFiles, onBack,
}: ComposerProps) {
  const { text: value = "", target = "", reviewFiles = false } = draft ?? {};
  const missingTarget = !!target && !waiting && !refineTargets.includes(target);
  const field = useRef<HTMLTextAreaElement>(null);
  const initialText = useRef(value);
  const setValue = (text: string) => onDraft(text ? { text, target, reviewFiles } : { text: "", target });
  const setTarget = (agent: string) => onDraft({ text: value, target: agent, reviewFiles });

  // Only focus on arrival. Updating a controlled draft must not move the caret.
  useEffect(() => {
    const el = field.current;
    if (!initialText.current || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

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
  const canRun = !missingTarget && !reviewFiles && !attaching && !overLimit && !waiting && value.trim() !== "" && connection === "connected" && !missing;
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
    field.current?.focus();
  };

  return (
    <main className="home-screen" data-waiting={waiting}>
      <form
        autoComplete="off"
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {onBack && (
          <button type="button" onClick={onBack} className="back-to-run">
            <ArrowLeft size={16} aria-hidden /> Back to run
          </button>
        )}
        <div className="home-intro">
          {!onBack && <Logo size={68} />}
          <h1>
            <label htmlFor="prompt">
              {target ? `What should ${agentLabel(target)} change?` : onBack ? "What’s next?" : "What should we work on?"}
            </label>
          </h1>
          {target && !missingTarget && <p>Only this agent will run again. Your other files stay the same.</p>}
        </div>

        <div className="prompt-bar">
          <textarea
            ref={field}
            id="prompt"
            rows={2}
            enterKeyHint="go"
            aria-describedby="prompt-hint"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={target ? "Describe the changes you want…" : "Describe a task for your agents…"}
          />
          <div className="prompt-toolbar">
            {workspacePicker}
            {history}
            <label className="prompt-tool" title="Attach files">
              <Paperclip size={17} aria-hidden />
              <span>Attach</span>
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
              <button type="button" className="file-count" onClick={onShowFiles} aria-haspopup="dialog">
                <span className="sr-only">Manage files. Agents will read </span>
                {selectedCount === fileCount ? fileCount : `${selectedCount}/${fileCount}`} {fileCount === 1 ? "file" : "files"}
              </button>
            )}
            <span id="prompt-hint" className="sr-only">Enter to run. Shift + Enter for a new line.</span>
            <button type="submit" disabled={!canRun} title="Run (Enter)" className="run-button">
              Run <ArrowUp size={17} strokeWidth={2.2} aria-hidden />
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

        {reviewFiles ? (
          <p className="draft-note" role="status">
            Check the file selection and reattach any missing uploads.{" "}
            <button type="button" onClick={() => onDraft({ text: value, target })}>
              {selectedCount ? "Use selected files" : "Continue without files"}
            </button>
          </p>
        ) : restored && value && (
          <p className="draft-note" role="status">
            Draft restored in this tab.{" "}
            <button type="button" onClick={() => { onDraft({ text: "" }); field.current?.focus(); }}>
              Discard draft
            </button>
          </p>
        )}
        {missingTarget && (
          <p className="draft-note" role="alert">
            {agentLabel(target)} is unavailable for this result. Choose how to run the draft.
          </p>
        )}

        {refineTargets.length > 0 || missingTarget ? (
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
          <div className="prompt-examples" role="group" aria-label="Example prompts" data-hidden={!!value.trim() && !EXAMPLES.some(({ prompt }) => prompt === value)}>
            {EXAMPLES.map(({ title, prompt, agent }) => (
              <button key={agent} type="button" onClick={() => fill(prompt)} title={prompt}>
                <AgentIcon id={agent} size={18} />
                {title}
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
            <span className="late-notice">Connecting to workspace…</span>
          ) : missing ? (
            <p>
              Add <code>GROQ_API_KEY</code> or <code>GEMINI_API_KEY</code> to <code>backend/.env</code> and restart the backend.
            </p>
          ) : (
            <span className="sr-only">
              {ready.length ? `${ready.join(" and ")} ${ready.length === 1 ? "is" : "are"} ready` : "Workspace connected"}
            </span>
          )}
        </div>
      </form>
    </main>
  );
}
