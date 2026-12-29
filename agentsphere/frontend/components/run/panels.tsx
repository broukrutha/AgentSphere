"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import ProviderBadge from "@/components/ProviderBadge";
import { useFollowed } from "@/hooks/useFollowed";
import { useNow } from "@/hooks/useTicker";
import { agentLabel, agentRole, baseAgentId } from "@/lib/agents";
import { activityOf, formatDuration, prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";
import { openingOf, tailOf, type Excerpt } from "@/lib/plain";
import { withStage } from "@/lib/stage/store";
import { namesOf, type Beat, type StoryStep } from "@/lib/story";

const nodeOf = (live: LiveRun, id: string): LiveNode | undefined => live.nodes[id] ?? live.nodes[baseAgentId(id)];

/** Types a finished text as far as the playhead is into its step. */
function Retyped({ beatKey, excerpt }: { beatKey: string; excerpt: Excerpt }) {
  const box = useRef<HTMLSpanElement>(null);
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
  return (
    <pre className="run-text" data-code={excerpt.code} data-from="top">
      <span ref={box} />
    </pre>
  );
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
  const searches = (node?.searches ?? []).slice(-5);
  return (
    <ul className="run-text" data-many={searches.length > 3} aria-label="Searches">
      {searches.map((search) => (
        <li key={search.query} className="flex shrink-0 items-start gap-2.5">
          {search.status === "running" ? (
            <Loader2 size={16} className="mt-1 shrink-0 animate-spin motion-reduce:animate-none" aria-label="Searching" />
          ) : search.status === "error" ? (
            <X size={16} strokeWidth={2.6} className="mt-1 shrink-0" aria-label="Nothing found" />
          ) : (
            <Check size={16} strokeWidth={2.8} className="mt-1 shrink-0" aria-label="Found" />
          )}
          <span className="run-search min-w-0">{search.query}</span>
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
  const followed = useFollowed(beat.ids.filter((one) => statuses[one] === "running"), live.focus);
  const id = [picked, followed].find((one) => one && beat.ids.includes(one)) ?? beat.ids[0];
  const node = nodeOf(live, id);
  const running = now && statuses[id] === "running";
  const output = results[id];
  const excerpt = useMemo(() => openingOf(output ?? ""), [output]);
  const clock = useNow(running);
  const elapsed = node?.startedAt ? (node.endedAt ?? (running ? clock : undefined)) : undefined;

  return (
    <>
      {beat.ids.length > 1 && (
        <div className="chip-row mb-3 flex flex-wrap gap-2 max-[760px]:mb-2" role="group" aria-label="Agents working at the same time">
          {beat.ids.map((one) => (
            <button key={one} type="button" aria-pressed={one === id} onClick={() => setPicked(one)} className="chip">
              {agentLabel(one)}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="headline">{agentLabel(id)}</h2>
        <button type="button" onClick={() => onRead(id)} className="min-h-[32px] text-[15px] font-semibold underline underline-offset-4 max-[360px]:hidden">
          {running ? "Read along" : "Read all of it"}
        </button>
      </div>
      <p className="mt-1 flex min-h-[26px] items-center gap-2.5 text-[var(--on-soft)]">
        <span className="truncate">{running ? activityOf(node) : agentRole(id)}</span>
        {elapsed !== undefined && node?.startedAt && <span className="shrink-0 tabular-nums">{formatDuration(Math.max(0, elapsed - node.startedAt))}</span>}
        <ProviderBadge model={node?.model} fellBack={node?.fellBack} compact className="shrink-0" />
      </p>
      {running || !output ? <Writing node={node} /> : <Retyped key={id} beatKey={beat.key} excerpt={excerpt} />}
    </>
  );
}

interface PlanPanelProps {
  prompt: string;
  steps: StoryStep[][];
  tasks: Record<string, string>;
  live: LiveRun;
}

export function PlanPanel({ prompt, steps, tasks, live }: PlanPanelProps) {
  const node = nodeOf(live, "orchestrator");
  // A long plan keeps to names; a short one has room to say who does what.
  const roomy = steps.flat().length <= 4;
  return (
    <>
      <h2 className="headline">{steps.length ? "This is the plan" : "Working out a plan"}</h2>
      {steps.length === 0 && <p className="mt-1 text-[var(--on-soft)]">{node?.text ? "Picking the agents for it" : activityOf(node)}</p>}
      {steps.length > 0 ? (
        <ol className="plan-list">
          {steps.map((step, i) => (
            <li key={i} className="flex gap-3">
              <span className="w-[1.1em] shrink-0 font-semibold tabular-nums">{i + 1}</span>
              <span className="min-w-0">
                <span className="font-semibold">{namesOf(step.map(({ id }) => id))}</span>
                {roomy &&
                  step.map(({ id }) =>
                    tasks[baseAgentId(id)] ? (
                      <span key={id} className="plan-task">
                        {tasks[baseAgentId(id)]}
                      </span>
                    ) : null
                  )}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        prompt && <p className="mt-4 line-clamp-6 whitespace-pre-wrap text-[17px]">{prompt}</p>
      )}
    </>
  );
}

interface AskPanelProps {
  beat: Beat;
  /** What the plan asks of each agent. */
  tasks: Record<string, string>;
  onDeny: () => void;
  now: boolean;
}

export function AskPanel({ beat, tasks, onDeny, now }: AskPanelProps) {
  const who = namesOf(beat.ids);
  const many = beat.ids.length > 1;
  const tool = beat.tool?.tool;
  const requests = beat.tools ?? [];
  return (
    <>
      <h2 className="headline">{tool ? requests.length > 1 ? `${requests.length} tools need approval` : `${who} wants to use a tool` : `${who} ${many ? "want" : "wants"} to start`}</h2>
      {tool ? (
        <>
          {requests.length > 1 && <p className="mt-2">Your decision applies to all requests below.</p>}
          <div className="mt-3 max-h-[28dvh] space-y-3 overflow-y-auto" tabIndex={0} role="region" aria-label="Tool requests">
            {requests.map(({ agent, request }) => (
              <div key={agent} className="rounded-xl bg-black/10 p-3">
                <p className="break-all text-sm font-semibold">{agentLabel(agent)} · <code>{request.tool}</code></p>
                <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[13px]">{JSON.stringify(request.arguments ?? {}, null, 2)}</pre>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          {beat.ids.map((id) => {
            const task = tasks[baseAgentId(id)];
            return task ? (
              <p key={id} className="mt-3 line-clamp-5 text-[17px] font-semibold">
                {many && `${agentLabel(id)}: `}
                {task}
              </p>
            ) : null;
          })}
          <p className="mt-2.5">{many ? "These steps need" : "This step needs"} your permission. Nothing happens until you answer.</p>
        </>
      )}
      <button type="button" onClick={onDeny} disabled={!now} className="pill pill-ghost mt-5">
        {beat.decision === "deny" ? "Denied" : beat.decision === "approve" ? "Allowed" : requests.length > 1 ? "Deny all tools" : tool ? "Deny this tool" : many ? "Deny and skip all" : "Deny and skip it"}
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
  /** Runs the failed step again; the finished ones are kept. */
  onRetry: () => void;
  /** Back to the prompt, to change it or send it again. */
  onEdit: () => void;
  onDetails: () => void;
}

export function EndPanel({ beat, steps, live, tokens, files, onOpen, onExport, onNext, onRetry, onEdit, onDetails }: EndPanelProps) {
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
          {failed && live.message ? `${live.message.replace(/[.\s]*$/, "")}. ` : ""}
          {worked === 0 ? "Nothing was finished before that." : failed ? "Finished steps are kept, so only this one runs again." : "What was finished is kept in the details."}
        </p>
        <div className="mt-5 flex flex-wrap gap-2.5">
          {failed && (
            <button type="button" onClick={onRetry} className="pill">
              Try again
            </button>
          )}
          <button type="button" onClick={onEdit} className={failed ? "pill pill-ghost" : "pill"}>
            {failed ? "Change the prompt" : "Start again"}
          </button>
          {worked > 0 && (
            <button type="button" onClick={onDetails} className="pill pill-ghost">
              See details
            </button>
          )}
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
      <div className="end-room" aria-hidden />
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
