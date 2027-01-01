"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Download, Loader2, Plus, X } from "lucide-react";
import ProviderBadge from "@/components/ProviderBadge";
import { useFollowed } from "@/hooks/useFollowed";
import { useNow } from "@/hooks/useTicker";
import { agentLabel, agentRole, baseAgentId } from "@/lib/agents";
import { activityOf, formatDuration, prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";
import { openingOf, tailOf, taskText } from "@/lib/plain";
import { namesOf, type Beat, type StoryStep } from "@/lib/story";

const nodeOf = (live: LiveRun, id: string): LiveNode | undefined => live.nodes[id] ?? live.nodes[baseAgentId(id)];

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
        <button type="button" onClick={() => onRead(id)} className="min-h-[36px] text-sm font-medium text-accent-fg hover:underline">
          {running ? "Live output" : "View output"}
        </button>
      </div>
      <p className="mt-1 flex min-h-[26px] flex-wrap items-center gap-2 text-sm text-ink-muted">
        <span className="min-w-0">{running ? activityOf(node) : agentRole(id)}</span>
        {elapsed !== undefined && node?.startedAt && <span className="shrink-0 tabular-nums">{formatDuration(Math.max(0, elapsed - node.startedAt))}</span>}
        <ProviderBadge model={node?.model} fellBack={node?.fellBack} compact className="shrink-0" />
      </p>
      {running || !output ? <Writing node={node} /> : <pre className="run-text" data-code={excerpt.code}>{excerpt.text}</pre>}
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
  // Keep longer plans compact.
  const roomy = steps.flat().length <= 4;
  return (
    <>
      <h2 className="headline">{steps.length ? "Execution plan" : "Planning your run"}</h2>
      {steps.length === 0 && <p className="mt-1 text-ink-muted">{node?.text ? "Choosing agents…" : activityOf(node)}</p>}
      {steps.length > 0 ? (
        <ol className="plan-list">
          {steps.map((step, i) => (
            <li key={i} className="flex gap-3">
              <span className="w-[1.1em] shrink-0 font-semibold tabular-nums">{i + 1}</span>
              <span className="min-w-0">
                <span className="font-semibold">{namesOf(step.map(({ id }) => id))}</span>
                {roomy &&
                  step.map(({ id }) => {
                    const agent = baseAgentId(id);
                    const task = taskText(agent, tasks[agent]);
                    return task ? <span key={id} className="plan-task">{task}</span> : null;
                  })}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        prompt && <p className="mt-4 whitespace-pre-wrap text-[15px]">{prompt}</p>
      )}
    </>
  );
}

interface AskPanelProps {
  beat: Beat;
  /** What the plan asks of each agent. */
  tasks: Record<string, string>;
  onDeny: () => void;
  allow: ReactNode;
}

export function AskPanel({ beat, tasks, onDeny, allow }: AskPanelProps) {
  const who = namesOf(beat.ids);
  const many = beat.ids.length > 1;
  const tool = beat.tool?.tool;
  const requests = beat.tools ?? [];
  const title = tool
    ? requests.length > 1 ? `${requests.length} tool requests` : `${who} requested a tool`
    : `${who} requested permission to start`;
  return (
    <>
      <h2 className="headline">{title}</h2>
      {tool ? (
        <>
          {allow && requests.length > 1 && <p className="mt-2">Your decision applies to all requests below.</p>}
          <div className="mt-3 max-h-[28dvh] space-y-3 overflow-y-auto" tabIndex={0} role="region" aria-label="Tool requests">
            {requests.map(({ agent, request }) => (
              <div key={agent} className="rounded-xl border border-line bg-surface-raised p-3">
                <p className="break-all text-sm font-semibold">{agentLabel(agent)} · <code>{request.tool}</code></p>
                <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[13px]">{JSON.stringify(request.arguments ?? {}, null, 2)}</pre>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          {beat.ids.map((id) => {
            const agent = baseAgentId(id);
            const task = taskText(agent, tasks[agent]);
            return task ? (
              <p key={id} className="mt-3 whitespace-pre-wrap text-[15px] text-ink-soft">
                {many && `${agentLabel(id)}: `}
                {task}
              </p>
            ) : null;
          })}
        </>
      )}
      {allow ? (
        <div className="mt-6 flex flex-wrap gap-2">
          {allow}
          <button type="button" onClick={onDeny} className="btn btn-ghost">
            {requests.length > 1 ? "Deny all tools" : tool ? "Deny this tool" : many ? "Deny and skip all" : "Deny and skip"}
          </button>
        </div>
      ) : (
        <p className="mt-4 font-medium">{beat.decision === "deny" ? "Denied" : beat.decision === "approve" ? "Approved" : "No active request"}</p>
      )}
    </>
  );
}

export function MergePanel({ steps, live }: { steps: StoryStep[][]; live: LiveRun }) {
  const parts = steps.flat().filter(({ status }) => status === "completed");
  return (
    <>
      <h2 className="headline">Combining outputs</h2>
      <p className="mt-1 text-ink-muted">
        {prettyActivity(nodeOf(live, "merger")?.activity) ?? (parts.length === 1 ? "Preparing your result" : `Preparing results from ${parts.length} agents`)}
      </p>
      <ul className="mt-4 space-y-1 text-[15px] font-medium">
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
  files: number;
  onOpen: () => void;
  onExport?: () => void;
  hasDraft: boolean;
  onNext: () => void;
  /** Runs the failed step again; the finished ones are kept. */
  onRetry: () => void;
  /** Back to the prompt, to change it or send it again. */
  onEdit: () => void;
}

export function EndPanel({ beat, steps, live, files, onOpen, onExport, hasDraft, onNext, onRetry, onEdit }: EndPanelProps) {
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
        <p className="mt-2.5 max-w-[64ch] break-words text-ink-muted">
          {failed && live.message ? `${live.message.replace(/[.\s]*$/, "")}. ` : ""}
          {worked === 0 ? "Nothing was finished before that." : failed ? "Finished steps are kept, so only this one runs again." : "What was finished is kept in the details."}
        </p>
        <div className="mt-5 flex flex-wrap gap-2.5">
          {failed && (
            <button type="button" onClick={onRetry} className="btn btn-primary">
              Try again
            </button>
          )}
          <button type="button" onClick={onEdit} className={failed ? "btn btn-ghost" : "btn btn-primary"}>
            {failed ? "Change the prompt" : "Start again"}
          </button>
        </div>
      </>
    );
  }
  return (
    <div className="result-toolbar">
      <div>
        <h2 className="headline">Result</h2>
        <p className="text-sm text-ink-muted">
          {files > 0 && `${files} ${files === 1 ? "file" : "files"} · `}
          {worked} {worked === 1 ? "agent" : "agents"}{skipped > 0 && ` · ${skipped} skipped`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onOpen} className="btn btn-ghost" title="Open full result">
          <ArrowUpRight size={16} aria-hidden />Open
        </button>
        {onExport && (
          <button type="button" onClick={onExport} className="btn btn-ghost">
            <Download size={16} aria-hidden />Export
          </button>
        )}
        <button type="button" onClick={onNext} className="btn btn-primary">
          <Plus size={16} aria-hidden />{hasDraft ? "Resume draft" : "Next prompt"}
        </button>
      </div>
    </div>
  );
}
