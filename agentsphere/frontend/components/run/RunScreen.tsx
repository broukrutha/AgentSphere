"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanelRight, Square } from "lucide-react";
import HoldToAllow from "@/components/run/HoldToAllow";
import ResultSheet from "@/components/run/ResultSheet";
import Timeline from "@/components/run/Timeline";
import { AskPanel, EndPanel, MergePanel, PlanPanel, StepPanel } from "@/components/run/panels";
import { useNow } from "@/hooks/useTicker";
import type { ArtifactFile } from "@/lib/inferFilename";
import { formatDuration, type LiveRun } from "@/lib/liveRun";
import { namesOf, upcomingWords, type Beat, type Decision, type StoryStep } from "@/lib/story";
import type { ConnectionStatus, SpecialistResult } from "@/lib/types";

interface RunScreenProps {
  workspacePicker: ReactNode;
  history: ReactNode;
  review: number;
  connection: ConnectionStatus;
  onReconnect: () => void;
  beats: Beat[];
  steps: StoryStep[][];
  prompt: string;
  /** Just started from the form, which had the focus. */
  fresh: boolean;
  /** What the plan asks of each agent. */
  tasks: Record<string, string>;
  live: LiveRun;
  results: SpecialistResult[];
  artifact: string;
  files: ArtifactFile[];
  tokens: number | null;
  isRunning: boolean;
  /** False when the answer could not be sent. */
  onAnswer: (decision: Decision) => boolean;
  onStop: () => void;
  onExport?: () => void;
  hasDraft: boolean;
  onNext: () => void;
  onRetry: () => void;
  onEdit: () => void;
  /** The details are open beside the run. */
  detailsOpen: boolean;
  /** Opens activity or one agent’s output beside the run. */
  onRead: (id?: string) => void;
  onCloseDetails: () => void;
  /** Opens the finished result, large. */
  onOpen: () => void;
}

function RunSummary({ live, tokens }: Pick<RunScreenProps, "live" | "tokens">) {
  const working = live.phase === "running";
  const clock = useNow(working);
  const elapsed = working && live.startedAt ? Math.max(0, clock - live.startedAt) : live.elapsedMs;
  const total = live.tokens ?? tokens;
  const phase = {
    paused: "Awaiting approval", running: "Running", completed: "Completed",
    cancelled: "Stopped", error: "Failed", idle: "Idle",
  }[live.phase];
  return (
    <div className="run-summary">
      <span data-phase={live.phase}>{phase}</span>
      {elapsed !== undefined && <span>{formatDuration(elapsed)}</span>}
      {!!total && <span>{total.toLocaleString()} tokens</span>}
    </div>
  );
}

export default function RunScreen({
  workspacePicker,
  history,
  review,
  connection,
  onReconnect,
  beats,
  steps,
  prompt,
  fresh,
  tasks,
  live,
  results,
  artifact,
  files,
  tokens,
  isRunning,
  onAnswer,
  onStop,
  onExport,
  hasDraft,
  onNext,
  onRetry,
  onEdit,
  detailsOpen,
  onRead,
  onCloseDetails,
  onOpen,
}: RunScreenProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(false);
  const newest = beats[beats.length - 1];
  const index = selected === null ? -1 : beats.findIndex((item) => item.key === selected);
  const at = index === -1 ? beats.length - 1 : index;
  const beat = beats[at];
  const now = at === beats.length - 1;
  const ended = newest.kind === "end";
  const outputs = useMemo(() => Object.fromEntries(results.map((result) => [result.id, result.output])), [results]);
  const sources = useMemo(() => Object.values(live.nodes).find((node) => node.sources.length > 0)?.sources ?? [], [live.nodes]);

  // Follow new events immediately. Replay is opt-in and never blocks a request.
  const request = newest.kind === "ask" && !newest.decision ? newest.key : null;
  useEffect(() => {
    setReplaying(false);
    setSelected(null);
  }, [review, request, ended]);

  const nextKey = beats[at + 1]?.key;
  useEffect(() => {
    if (!replaying || !ended) return;
    if (!nextKey) {
      setReplaying(false);
      return;
    }
    const timer = window.setTimeout(() => setSelected(nextKey), 2400);
    return () => window.clearTimeout(timer);
  }, [replaying, ended, nextKey]);

  // The form, and later a button that was pressed, is gone with the step it
  // belonged to. Whoever used it carries on from here, not from the page's top.
  const screen = useRef<HTMLElement>(null);
  const inside = useRef(fresh);
  useEffect(() => {
    if (inside.current && document.activeElement === document.body) screen.current?.focus({ preventScroll: true });
  }, [beat.key]);

  const canAnswer = beat.kind === "ask" && now && connection === "connected" && live.phase === "paused" && !beat.decision;
  const panel = beat.kind === "plan" ? (
    <PlanPanel prompt={prompt} steps={steps} tasks={tasks} live={live} />
  ) : beat.kind === "step" ? (
    <StepPanel beat={beat} steps={steps} live={live} results={outputs} now={now} onRead={onRead} />
  ) : beat.kind === "ask" ? (
    <AskPanel
      beat={beat}
      tasks={tasks}
      onDeny={() => onAnswer("deny")}
      allow={canAnswer && (
        <HoldToAllow
          key={beat.key}
          label={beat.tools && beat.tools.length > 1 ? `all ${beat.tools.length} tool requests` : `${namesOf(beat.ids)}${beat.tool?.tool ? ` to use ${beat.tool.tool}` : " to start"}`}
          onAllow={() => onAnswer("approve")}
        />
      )}
    />
  ) : beat.kind === "merge" ? (
    <MergePanel steps={steps} live={live} />
  ) : (
    <EndPanel
      beat={beat}
      steps={steps}
      live={live}
      files={files.length}
      onOpen={onOpen}
      onExport={onExport}
      hasDraft={hasDraft}
      onNext={onNext}
      onRetry={onRetry}
      onEdit={onEdit}
    />
  );

  return (
    <main
      ref={screen}
      tabIndex={-1}
      onFocus={() => void (inside.current = true)}
      onBlur={(event) => {
        if (event.target.isConnected) inside.current = event.currentTarget.contains(event.relatedTarget);
      }}
      className="run-screen"
    >
      <h1 className="sr-only">Workspace run</h1>
      <div className="run-toolbar">
        {workspacePicker}
        {history}
        <button type="button" className="run-details" onClick={() => (detailsOpen ? onCloseDetails() : onRead())}
          aria-label={detailsOpen ? "Hide details" : "Details"} aria-expanded={detailsOpen} title="Outputs, live activity, graph and logs">
          <PanelRight size={17} aria-hidden />
          <span>{detailsOpen ? "Hide details" : "Details"}</span>
        </button>
      </div>
      {connection !== "connected" && (
        <p role="status" className="mb-3 text-sm text-ink-muted">
          {connection === "connecting" ? "Reconnecting…" : (
            <>Offline. <button type="button" onClick={onReconnect} className="font-medium text-accent-fg">Reconnect</button></>
          )}
        </p>
      )}
      <div className="run-layout">
        <aside className="run-rail">
          <Timeline
            beats={beats}
            ahead={upcomingWords(beats, steps)}
            at={at}
            replaying={replaying}
            onSelect={(i) => {
              setReplaying(false);
              setSelected(i === beats.length - 1 ? null : beats[i].key);
            }}
            onReplay={() => {
              if (now) setSelected(beats[0].key);
              setReplaying(!replaying);
            }}
          />
          <div className="rail-meta">
            <RunSummary live={live} tokens={tokens} />
            {isRunning && (
              <button type="button" className="btn btn-sm btn-danger-ghost" onClick={onStop} aria-label="Stop the run">
                <Square size={11} fill="currentColor" aria-hidden /> Stop
              </button>
            )}
          </div>
        </aside>
        <div className="min-w-0">
          {!now && (
            <div className="review-banner">
              <span>{replaying ? "Replaying" : "Viewing"} step {at + 1} of {beats.length}</span>
              <button type="button" onClick={() => { setSelected(null); setReplaying(false); }}>
                {ended ? newest.outcome === "completed" ? "Back to result" : "Back to summary" : "Back to live"}
              </button>
            </div>
          )}
          <section className="run-panel" key={beat.key} data-kind={beat.kind}>
            {panel}
            {beat.outcome === "completed" && (
              <ResultSheet artifact={artifact} files={files} sources={sources} />
            )}
          </section>
        </div>
      </div>

      <p role="status" className="sr-only">
        {newest?.kind === "ask" && !newest.decision
          ? `${namesOf(newest.ids)} ${newest.tool?.tool ? `wants to use ${newest.tool.tool}` : "needs your permission to start"}.`
          : newest?.kind === "end"
            ? `Run ${newest.word.toLowerCase()}.`
            : newest
              ? `${namesOf(newest.ids)} working.`
              : ""}
      </p>
    </main>
  );
}
