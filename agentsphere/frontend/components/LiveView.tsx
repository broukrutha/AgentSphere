"use client";

import dynamic from "next/dynamic";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleDashed, ExternalLink, KeyRound, Loader2, Radio, Search, X } from "lucide-react";
import type { AgentTimelineNode, NodeStatus } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import { agentLabel, baseAgentId } from "@/lib/agents";
import {
  activityOf,
  formatDuration,
  linkCitations,
  type LiveNode,
  type LiveRun,
  type SourceRef,
} from "@/lib/liveRun";
import { useFollowed } from "@/hooks/useFollowed";
import { useNow } from "@/hooks/useTicker";
import { withoutHalfTable } from "@/lib/plain";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import { onTabKeys } from "@/lib/tabs";
import AgentIcon from "./AgentIcon";
import LiveDot from "./LiveDot";
import ProviderBadge from "./ProviderBadge";

const Markdown = dynamic(() => import("./Markdown"), { ssr: false });

interface LiveViewProps {
  live: LiveRun;
  timeline: AgentTimelineNode[];
  /** Finished outputs by node id; a finished step's live text is cleared. */
  results: Record<string, string>;
  health?: LlmHealth | null;
}

const DOT: Record<NodeStatus, string> = {
  idle: "bg-line-strong",
  pending: "bg-status-pending",
  running: "bg-status-running",
  completed: "bg-status-stable",
  error: "bg-status-error",
  cancelled: "bg-line-strong",
  skipped: "bg-line-strong",
};

function liveOf(live: LiveRun, id: string): LiveNode | undefined {
  return live.nodes[id] ?? live.nodes[baseAgentId(id)];
}

function domainOf(source: SourceRef): string {
  if (source.domain) return source.domain;
  try {
    return new URL(source.url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function SourceChip({ source }: { source: SourceRef }) {
  const domain = domainOf(source);
  return (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      title={source.title}
      className="live-source group flex min-w-0 items-center gap-2.5 rounded-[9px] border border-line bg-surface px-2.5 py-2 transition-colors hover:border-accent/60"
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-soft font-mono text-meta font-semibold text-accent-fg" aria-hidden>
        {source.id}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-ink">{source.title}</span>
        <span className="block truncate font-mono text-meta text-ink-muted">{domain}</span>
      </span>
      <ExternalLink size={12} aria-hidden className="shrink-0 text-ink-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
    </a>
  );
}

// What the researcher is looking up and what it found, as it happens.
function ResearchCard({ node }: { node: LiveNode }) {
  const queries = useMemo(() => {
    const seen = new Map(node.searches.map((s) => [s.query, s]));
    const planned = node.plannedQueries.map((q) => seen.get(q) ?? { query: q, status: "queued" as const });
    const extra = node.searches.filter((s) => !node.plannedQueries.includes(s.query));
    return [...planned, ...extra];
  }, [node.plannedQueries, node.searches]);

  const cardRef = useRef<HTMLDivElement>(null);
  const shownQueries = useRef(0);
  const shownSources = useRef(0);

  // Only what just arrived moves; everything already on screen stays put.
  useGSAP(
    () => {
      const root = cardRef.current;
      if (!root) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(".live-query"));
      const sources = Array.from(root.querySelectorAll<HTMLElement>(".live-source"));
      const newItems = items.slice(shownQueries.current);
      const newSources = sources.slice(shownSources.current);
      shownQueries.current = items.length;
      shownSources.current = sources.length;
      gsap.matchMedia().add(MOTION_OK, () => {
        if (newItems.length) {
          gsap.from(newItems, { opacity: 0, x: -8, duration: 0.4, stagger: 0.04, ease: EASE.out, clearProps: "transform,opacity" });
        }
        if (newSources.length) {
          gsap.from(newSources, { opacity: 0, y: 8, scale: 0.97, duration: 0.45, stagger: 0.04, ease: EASE.out, clearProps: "transform,opacity" });
        }
      });
    },
    { dependencies: [queries.length, node.sources.length], scope: cardRef }
  );

  if (queries.length === 0 && node.sources.length === 0) return null;
  const done = queries.filter((q) => q.status === "done" || q.status === "error").length;

  return (
    <div ref={cardRef} className="mb-5 rounded-[11px] border border-line bg-surface-raised p-3.5">
      {queries.length > 0 && (
        <>
          <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-ink">
            <Search size={13} className="text-accent-fg" aria-hidden />
            Web research
            <span className="ml-auto font-mono text-meta font-normal tabular-nums text-ink-muted">
              {done}/{queries.length} searches
            </span>
          </div>
          <ul className="space-y-1.5">
            {queries.map((q) => (
              <li key={q.query} className="live-query flex items-center gap-2 text-xs">
                {q.status === "running" ? (
                  <Loader2 size={13} className="shrink-0 animate-spin text-accent-fg motion-reduce:animate-none" aria-label="Searching" />
                ) : q.status === "done" ? (
                  <Check size={13} className="shrink-0 text-status-stable-fg" aria-label="Done" />
                ) : q.status === "error" ? (
                  <X size={13} className="shrink-0 text-status-error-fg" aria-label="Failed" />
                ) : (
                  <CircleDashed size={13} className="shrink-0 text-ink-muted" aria-label="Queued" />
                )}
                <span className={`min-w-0 flex-1 truncate ${q.status === "queued" ? "text-ink-muted" : "text-ink-soft"}`} title={q.query}>
                  {q.query}
                </span>
                {"found" in q && typeof q.found === "number" && (
                  <span className="shrink-0 font-mono text-meta text-ink-muted">{q.found} found</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {node.sources.length > 0 && (
        <>
          <div className={`mb-2 text-xs font-semibold text-ink ${queries.length ? "mt-4" : ""}`}>
            Sources <span className="font-normal text-ink-muted">({node.sources.length})</span>
          </div>
          <div className="grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,180px),1fr))]">
            {node.sources.map((s) => (
              <SourceChip key={`${s.id}-${s.url}`} source={s} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function EmptyLive({ health }: { health?: LlmHealth | null }) {
  const missingKeys = health && !health.ready;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div
        className={`flex h-10 w-10 items-center justify-center rounded-[11px] ${
          missingKeys ? "bg-status-pending-soft text-status-pending-fg" : "bg-accent-soft text-accent-fg"
        }`}
      >
        {missingKeys ? <KeyRound size={18} aria-hidden /> : <Radio size={18} aria-hidden />}
      </div>
      <p className="text-sm font-semibold text-ink">{missingKeys ? "Add a model key to start" : "Nothing running yet"}</p>
      <p className="max-w-[34ch] text-[13px] leading-relaxed text-ink-muted">
        {missingKeys ? (
          <>
            Put <code className="font-mono text-xs text-ink-soft">GROQ_API_KEY</code> or{" "}
            <code className="font-mono text-xs text-ink-soft">GEMINI_API_KEY</code> in{" "}
            <code className="font-mono text-xs text-ink-soft">backend/.env</code> and restart the backend. With both, each
            agent falls back to the other provider.
          </>
        ) : (
          "Start a run to read each agent's plan, searches and answer here as it writes them."
        )}
      </p>
    </div>
  );
}

/**
 * Follows the run live: which step is working, what it is searching, and the
 * words it is writing as they arrive, so long research never looks stuck.
 */
export default function LiveView({ live, timeline, results, health }: LiveViewProps) {
  const [pinned, setPinned] = useState<string | null>(null);
  const steps = timeline.filter((n) => n.status !== "idle");
  const running = steps.filter((n) => n.status === "running");

  // Follow a step that is working unless the user picked one.
  const followed = useFollowed(running.map((n) => n.id), live.focus) ?? steps[steps.length - 1]?.id;
  const selected = pinned && steps.some((n) => n.id === pinned) ? pinned : followed;
  const node = selected ? liveOf(live, selected) : undefined;
  const step = steps.find((n) => n.id === selected);
  const status = step?.status;
  const isLive = status === "running";

  // A finished step's live text is cleared; show its final output instead.
  const rawText = node?.text || (selected ? results[selected] ?? results[baseAgentId(selected)] ?? "" : "");
  const text = useDeferredValue(rawText);
  const shown = useMemo(
    () => linkCitations(isLive ? withoutHalfTable(text) : text, node?.sources ?? []),
    [text, isLive, node?.sources]
  );

  const now = useNow(isLive);
  const elapsed = !node?.startedAt
    ? undefined
    : node.endedAt
      ? node.endedAt - node.startedAt
      : isLive
        ? Math.max(0, now - node.startedAt)
        : undefined;

  // Stick to the bottom while text streams in, unless the reader scrolled up.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    stick.current = isLive;
    if (!isLive && scrollRef.current) scrollRef.current.scrollTop = 0;
    // Only when the reader switches step: finishing one must not move the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && isLive && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown, isLive, node?.searches.length, node?.sources.length]);

  if (steps.length === 0) return <EmptyLive health={health} />;

  const doing = isLive
    ? activityOf(node)
    : status === "completed"
      ? "Done"
      : status === "pending"
        ? step?.gated === false
          ? "Waiting for the approval in this step"
          : step?.owner
            ? "Waiting for your approval"
            : "Starting"
        : status === "cancelled"
          ? "Stopped"
          : status === "skipped"
            ? "Skipped: you denied this step"
            : node?.activity ?? "Failed";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line pr-2">
        <div role="tablist" aria-label="Steps of this run" onKeyDown={onTabKeys} className="no-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto px-3 py-2.5">
          {steps.map((item) => {
            const active = item.id === selected;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => setPinned(item.id === followed ? null : item.id)}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-accent/50 bg-accent-soft text-accent-fg"
                    : "border-line text-ink-muted hover:border-line-strong hover:text-ink"
                }`}
              >
                {item.status === "running" ? <LiveDot /> : <span aria-hidden className={`h-2 w-2 rounded-full ${DOT[item.status]}`} />}
                {agentLabel(item.id)}
              </button>
            );
          })}
        </div>
        {pinned && selected !== followed && (
          <button type="button" onClick={() => setPinned(null)} className="btn btn-sm btn-ghost shrink-0">
            Follow live
          </button>
        )}
      </div>

      {selected && (
        <div className="flex shrink-0 items-center gap-2.5 border-b border-line bg-surface-raised px-4 py-2.5">
          <AgentIcon id={selected} size={16} className="shrink-0 text-ink-muted" />
          <span className="min-w-0 flex-1 truncate text-[13px] text-ink-muted" title={node?.activity}>
            <span className="font-semibold text-ink">{agentLabel(selected)}</span>
            <span className="mx-1.5" aria-hidden>
              ·
            </span>
            {doing}
          </span>
          <ProviderBadge model={node?.model} fellBack={node?.fellBack} compact className="shrink-0" />
          <span className="shrink-0 font-mono text-meta tabular-nums text-ink-muted">{formatDuration(elapsed)}</span>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4 focus-visible:!outline-offset-[-2px]"
        tabIndex={0}
        role="region"
        aria-label={selected ? `${agentLabel(selected)} output` : "Live output"}
      >
        {node && <ResearchCard key={selected} node={node} />}
        {shown ? (
          <div className={isLive && node?.text ? "live-caret" : undefined}>
            <Markdown>{shown}</Markdown>
          </div>
        ) : isLive ? (
          <div className="space-y-2.5 pt-1" role="status" aria-label="Thinking">
            <div className="skeleton h-2.5 w-11/12" />
            <div className="skeleton h-2.5 w-4/5" />
            <div className="skeleton h-2.5 w-2/3" />
          </div>
        ) : (
          <p className="text-[13px] text-ink-muted">
            {status === "pending" ? "This step has not started yet." : "This step wrote no output."}
          </p>
        )}
      </div>
    </div>
  );
}
