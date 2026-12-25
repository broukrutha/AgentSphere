"use client";

import { useEffect, useMemo, useRef } from "react";
import { PanelRight } from "lucide-react";
import HoldToAllow from "@/components/run/HoldToAllow";
import ResultSheet from "@/components/run/ResultSheet";
import Swap from "@/components/run/Swap";
import Timeline from "@/components/run/Timeline";
import { AskPanel, EndPanel, MergePanel, PlanPanel, StepPanel } from "@/components/run/panels";
import { agentLabel } from "@/lib/agents";
import type { ArtifactFile } from "@/lib/inferFilename";
import type { LiveRun } from "@/lib/liveRun";
import { getStage, useStageView, withStage } from "@/lib/stage/store";
import { namesOf, upcomingWords, type Beat, type Decision, type StoryStep } from "@/lib/story";
import type { SpecialistResult } from "@/lib/types";

interface RunScreenProps {
  beats: Beat[];
  steps: StoryStep[][];
  prompt: string;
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
  onNext: () => void;
  onRetry: () => void;
  /** Opens the details, at one agent's output or at the result. */
  onRead: (id?: string) => void;
  /** Opens the finished result, large. */
  onOpen: () => void;
}

const STATUS: Record<string, string> = {
  running: "working",
  completed: "done",
  skipped: "skipped",
  error: "failed",
  cancelled: "stopped",
  pending: "waiting",
};

/** A run: what the agents are doing now, or did at the playhead. */
export default function RunScreen({
  beats,
  steps,
  prompt,
  live,
  results,
  artifact,
  files,
  tokens,
  isRunning,
  onAnswer,
  onStop,
  onExport,
  onNext,
  onRetry,
  onRead,
  onOpen,
}: RunScreenProps) {
  const at = useStageView((view) => view.beat);
  const isLive = useStageView((view) => view.live);
  const beat = beats[at];
  const newest = beats[beats.length - 1];
  const now = isLive && at === beats.length - 1;
  const outputs = useMemo(() => Object.fromEntries(results.map((result) => [result.id, result.output])), [results]);
  const sources = useMemo(() => Object.values(live.nodes).find((node) => node.sources.length > 0)?.sources ?? [], [live.nodes]);
  const team = useMemo(() => steps.flat().slice(0, 9), [steps]);
  const teamKey = team.map(({ id }) => id).join();

  // The stage moves the names along with the icons they belong to.
  const names = useRef<HTMLDivElement>(null);
  const orbit = useRef<SVGPathElement>(null);
  useEffect(
    () => withStage((stage) => stage.label(Array.from(names.current?.children ?? []) as HTMLElement[], orbit.current)),
    [teamKey]
  );
  useEffect(() => {
    // The stage aims at this screen, so it measures it once it is here.
    const forget = withStage((stage) => stage.settle(false));
    return () => {
      forget();
      getStage()?.label([], null);
    };
  }, []);

  const asking = beat?.kind === "ask";
  const panel = !beat ? null : beat.kind === "plan" ? (
    <PlanPanel prompt={prompt} steps={now || at > 0 || beats.length > 1 ? steps : []} live={live} />
  ) : beat.kind === "step" ? (
    <StepPanel beat={beat} steps={steps} live={live} results={outputs} now={now} onRead={onRead} />
  ) : beat.kind === "ask" ? (
    <AskPanel beat={beat} now={now && !beat.decision} onDeny={() => onAnswer("deny")} />
  ) : beat.kind === "merge" ? (
    <MergePanel steps={steps} live={live} />
  ) : (
    <EndPanel
      beat={beat}
      steps={steps}
      live={live}
      tokens={tokens}
      files={files.length}
      onOpen={onOpen}
      onExport={onExport}
      onNext={onNext}
      onRetry={onRetry}
      onDetails={() => onRead()}
    />
  );

  return (
    <main className="run-screen scene on-field">
      <div data-anchor="room" className="absolute left-[var(--gut)] right-[var(--gut)] top-0 h-0" />
      <svg className="orbit-path" aria-hidden>
        <path ref={orbit} />
      </svg>
      <div ref={names} className="orbit-names" aria-hidden>
        {team.map(({ id, status }) => (
          <span key={id}>
            {agentLabel(id)}
            <small>{STATUS[status] ?? "next"}</small>
          </span>
        ))}
      </div>

      <ResultSheet finished={newest?.outcome === "completed"} artifact={artifact} files={files} sources={sources} />

      <div data-anchor="hub" className="run-hub">
        {asking && (
          <HoldToAllow
            label={`${namesOf(beat.ids)}${beat.tool?.tool ? ` to use ${beat.tool.tool}` : " to start"}`}
            answered={!now || Boolean(beat.decision)}
            onAllow={() => onAnswer("approve")}
          />
        )}
      </div>

      {panel && (
        <Swap id={beat.key} className="run-panel">
          {panel}
        </Swap>
      )}

      {beat && (
        <>
          <Timeline beats={beats} ahead={upcomingWords(beats, steps)} live={live} tokens={tokens} isRunning={isRunning} onStop={onStop} />
          <button type="button" onClick={() => onRead()} className="head-item absolute bottom-[86px] right-[calc(var(--gut)-8px)] max-md:bottom-[62px]" title="Every output, the live text, the graph and the log">
            <PanelRight size={18} strokeWidth={2.2} aria-hidden />
            Details
          </button>
        </>
      )}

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
