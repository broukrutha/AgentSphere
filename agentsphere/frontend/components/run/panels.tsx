"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import ProviderBadge from "@/components/ProviderBadge";
import { useNow } from "@/hooks/useTicker";
import { agentLabel, agentRole, baseAgentId } from "@/lib/agents";
import { formatDuration, prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";
import { openingOf, tailOf, type Excerpt } from "@/lib/plain";
import { withStage } from "@/lib/stage/store";
import { namesOf, type Beat, type StoryStep, stepWord } from "@/lib/story";

const nodeOf = (live: LiveRun, id: string): LiveNode | undefined => live.nodes[id] ?? live.nodes[baseAgentId(id)];

/** Types a finished text as far as the playhead is into its step. */
function Retyped({ beatKey, excerpt }: { beatKey: string; excerpt: Excerpt }) {
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let stop: (() => void) | undefined;
    let shown = -1;
    const cancel = withStage((stage) => {
      stop = stage.watch(({ head, segments }) => {
        const segment = segments.find(({ beat }) => beat.key === beatKey);
        if (!segment || !box.current) return;
        const share = (head - segment.start - 0.45) / Math.max(0.5, segment.length - 0.9);
        const count = Math.round(excerpt.text.length * Math.min(1, Math.max(0, share)));
        if (count === shown) return;
        shown = count;
        box.current.textContent = excerpt.text.slice(0, count);
      });
    });
    return () => {
      cancel();
      stop?.();
    };
  }, [beatKey, excerpt]);
  return <pre ref={box} className="run-text" data-code={excerpt.code} data-from="top" />;
}

function Writing({ node }: { node?: LiveNode }) {
  const excerpt = useMemo(() => tailOf(node?.text ?? ""), [node?.text]);
  if (excerpt.text) {
    return (
      <pre className="run-text" data-code={excerpt.code}>
        <span className="run-caret">{excerpt.text}</span>
      </pre>
    );
  }
  // Nothing written yet: a researcher shows what it is looking up.
  return (
    <ul className="run-text" data-from="top" aria-label="Searches">
      {(node?.searches ?? []).slice(-6).map((search) => (
        <li key={search.query} className="shrink-0 truncate">
          {search.status === "running" ? "Searching " : search.status === "error" ? "Not found: " : "Found "}
          <span className="font-semibold">{search.query}</span>
        </li>
      ))}
    </ul>
  );
}

interface StepPanelProps {
  beat: Beat;
  steps: StoryStep[][];
  live: LiveRun;
  /** Finished outputs by node id. */
  results: Record<string, string>;
  /** The playhead is on this step and it is working right now. */
  now: boolean;
  onRead: (id: string) => void;
}

export function StepPanel({ beat, steps, live, results, now, onRead }: StepPanelProps) {
  const [picked, setPicked] = useState("");
  const statuses = Object.fromEntries(steps.flat().map(({ id, status }) => [id, status]));
  const writing = beat.ids.find((id) => live.focus && baseAgentId(id) === baseAgentId(live.focus) && statuses[id] === "running");
  const id = beat.ids.includes(picked) ? picked : (now && (writing ?? beat.ids.find((one) => statuses[one] === "running"))) || beat.ids[0];
  const node = nodeOf(live, id);
  const running = now && statuses[id] === "running";
  const output = results[id];
  const excerpt = useMemo(() => openingOf(output ?? ""), [output]);
  const clock = useNow(running);
  const elapsed = node?.startedAt ? (node.endedAt ?? (running ? clock : undefined)) : undefined;

  return (
    <>
      {beat.ids.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Agents working at the same time">
          {beat.ids.map((one) => (
            <button key={one} type="button" aria-pressed={one === id} onClick={() => setPicked(one)} className="chip min-h-9 px-3.5 text-[14px] aria-pressed:bg-[var(--violet)] aria-pressed:text-white">
              {agentLabel(one)}
            </button>
          ))}
        </div>
      )}
      <h2 className="headline">{agentLabel(id)}</h2>
      <p className="mt-1 flex min-h-[26px] items-center gap-2.5 text-[var(--on-soft)]">
        <span className="truncate">{running ? (prettyActivity(node?.activity) ?? "Thinking") : agentRole(id)}</span>
        {elapsed !== undefined && node?.startedAt && <span className="shrink-0 tabular-nums">{formatDuration(Math.max(0, elapsed - node.startedAt))}</span>}
        <ProviderBadge model={node?.model} fellBack={node?.fellBack} compact className="shrink-0" />
      </p>
      {running || !output ? <Writing node={node} /> : <Retyped key={id} beatKey={beat.key} excerpt={excerpt} />}
      <button type="button" onClick={() => onRead(id)} className="mt-3 min-h-[32px] text-[15px] font-semibold underline underline-offset-4">
        {running ? "Read along" : "Read all of it"}
      </button>
    </>
  );
}

export function PlanPanel({ prompt, steps, live }: { prompt: string; steps: StoryStep[][]; live: LiveRun }) {
  const node = nodeOf(live, "orchestrator");
  return (
    <>
      <h2 className="headline">{steps.length ? "This is the plan" : "Working out a plan"}</h2>
      <p className="mt-1 text-[var(--on-soft)]">{steps.length ? agentRole("orchestrator") : (prettyActivity(node?.activity) ?? "Picking the agents for it")}</p>
      {steps.length > 0 ? (
        <ol className="mt-4 space-y-1 text-[17px] font-semibold">
          {steps.map((step, i) => (
            <li key={i}>
              {i + 1}. {stepWord(step.map(({ id }) => id))}
              <span className="ml-2 text-[14px] font-medium text-[var(--on-soft)]">{namesOf(step.map(({ id }) => id))}</span>
            </li>
          ))}
        </ol>
      ) : (
        prompt && <p className="mt-4 line-clamp-6 whitespace-pre-wrap text-[17px]">{prompt}</p>
      )}
    </>
  );
}

const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");

export function AskPanel({ beat, onDeny, now }: { beat: Beat; onDeny: () => void; now: boolean }) {
  const who = namesOf(beat.ids);
  const many = beat.ids.length > 1;
  const tool = beat.tool?.tool;
  const details = beat.tool?.arguments && typeof beat.tool.arguments === "object" ? Object.entries(beat.tool.arguments).slice(0, 4) : [];
  return (
    <>
      <h2 className="headline">{tool ? `${who} wants to use a tool` : `${who} ${many ? "want" : "wants"} to start`}</h2>
      {tool ? (
        <>
          <p className="mt-2.5">
            It is asking for <code>{tool}</code>
            {details.length > 0 ? " with:" : "."}
          </p>
          <dl className="mt-3 max-h-[28vh] space-y-1.5 overflow-y-auto text-[15px]">
            {details.map(([name, value]) => (
              <div key={name} className="flex gap-3">
                <dt className="shrink-0 font-semibold">{name}</dt>
                <dd className="line-clamp-3 min-w-0 break-words font-mono text-[13.5px] leading-[1.6]">{show(value)}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : (
        <p className="mt-2.5">{many ? "These steps need" : "This step needs"} your permission. Nothing happens until you answer.</p>
      )}
      <button type="button" onClick={onDeny} disabled={!now} className="pill pill-ghost mt-5">
        {beat.decision === "deny" ? "Denied" : beat.decision === "approve" ? "Allowed" : tool ? "Deny this tool" : "Deny and skip it"}
      </button>
    </>
  );
}

export function MergePanel({ steps, live }: { steps: StoryStep[][]; live: LiveRun }) {
  const parts = steps.flat().filter(({ status }) => status === "completed");
  return (
    <>
      <h2 className="headline">Putting it together</h2>
      <p className="mt-1 text-[var(--on-soft)]">
        {prettyActivity(nodeOf(live, "merger")?.activity) ?? (parts.length === 1 ? "One part becomes the result" : `${parts.length} parts become one result`)}
      </p>
      <ul className="mt-4 space-y-1 text-[17px] font-semibold">
        {parts.map(({ id }) => (
          <li key={id}>{agentLabel(id)}</li>
        ))}
      </ul>
    </>
  );
}

interface EndPanelProps {
  beat: Beat;
  steps: StoryStep[][];
  live: LiveRun;
  tokens: number | null;
  files: number;
  onOpen: () => void;
  onExport?: () => void;
  onNext: () => void;
  onRetry: () => void;
  onDetails: () => void;
}

export function EndPanel({ beat, steps, live, tokens, files, onOpen, onExport, onNext, onRetry, onDetails }: EndPanelProps) {
  const agents = steps.flat();
  const worked = agents.filter(({ status }) => status === "completed").length;
  const skipped = agents.filter(({ status }) => status === "skipped").length;

  if (beat.outcome !== "completed") {
    const failed = beat.outcome === "error";
    return (
      <>
        <h2 className="headline">
          {failed ? (live.failedNode ? `${agentLabel(live.failedNode)} could not finish` : "The run could not finish") : "The run was stopped"}
        </h2>
        <p className="mt-2.5 line-clamp-5 max-w-[44ch] break-words text-[var(--on-soft)]">
          {failed && live.message ? `${live.message} ` : ""}
          {worked > 0 ? "What was finished is kept in the details." : "Nothing was finished before that."}
        </p>
        <div className="mt-5 flex flex-wrap gap-2.5">
          <button type="button" onClick={onRetry} className="pill">
            Try again
          </button>
          <button type="button" onClick={onDetails} className="pill pill-ghost">
            See details
          </button>
        </div>
      </>
    );
  }
  const total = live.tokens ?? tokens;
  const facts = [
    `${worked} ${worked === 1 ? "agent" : "agents"} worked on it`,
    live.elapsedMs ? `for ${formatDuration(live.elapsedMs)}` : "",
  ].filter(Boolean);
  return (
    <>
      <h2 className="headline">{files > 1 ? `${files} files are ready` : "Your result is ready"}</h2>
      <p className="mt-2.5 max-w-[36ch]">
        {facts.join(" ")}
        {total ? ` and used ${total.toLocaleString()} tokens` : ""}.{skipped > 0 && ` ${skipped === 1 ? "One step was" : `${skipped} steps were`} skipped.`}
      </p>
      <div className="mt-5 flex flex-wrap gap-2.5">
        <button type="button" onClick={onOpen} className="pill">
          Open it
        </button>
        <button type="button" onClick={onNext} className="pill pill-ghost">
          Next prompt
        </button>
        {onExport && (
          <button type="button" onClick={onExport} className="pill pill-ghost">
            Export
          </button>
        )}
      </div>
    </>
  );
}
