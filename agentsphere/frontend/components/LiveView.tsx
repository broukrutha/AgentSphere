"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleDashed, ExternalLink, KeyRound, Loader2, Radio, Search, X } from "lucide-react";
import type { AgentTimelineNode } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import {
  formatDuration,
  linkCitations,
  prettyActivity,
  type LiveNode,
  type LiveRun,
  type SourceRef,
} from "@/lib/liveRun";
import { useNow } from "@/hooks/useTicker";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";
import Markdown from "./Markdown";
import ProviderBadge from "./ProviderBadge";

interface LiveViewProps {
  live: LiveRun;
  timeline: AgentTimelineNode[];
  /** Finished outputs by node id; a finished step's live text is cleared. */
  results: Record<string, string>;
  health?: LlmHealth | null;
}

const label = (id: string) =>
  id.split("__")[0].replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const base = (id: string) => id.split("__")[0];

function liveOf(live: LiveRun, id: string): LiveNode | undefined {
  return live.nodes[id] ?? live.nodes[base(id)];
}

// A steady color per domain so the same site always gets the same avatar.
function domainHue(domain: string): number {
  let hash = 0;
  for (let i = 0; i < domain.length; i++) hash = (hash * 33 + domain.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function SourceChip({ source }: { source: SourceRef }) {
  const domain = source.domain || (() => {
    try {
      return new URL(source.url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const hue = domainHue(domain);
  return (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      title={source.title}
      className="live-source group flex min-w-0 items-center gap-2 rounded-lg border border-white/60 bg-white/55 px-2 py-1.5 transition-colors hover:border-accent/30 hover:bg-white/80"
    >
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-bold uppercase text-white"
        style={{ background: `hsl(${hue} 55% 48%)` }}
        aria-hidden
      >
        {(domain || "?").charAt(0)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[11px] font-medium text-gray-800">{source.title}</span>
        <span className="block truncate font-mono text-[9.5px] text-gray-500">
          [{source.id}] {domain}
        </span>
      </span>
      <ExternalLink size={11} className="shrink-0 text-gray-400 opacity-0 transition-opacity group-hover:opacity-100" />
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
          gsap.fromTo(newItems, { opacity: 0, x: -8 }, { opacity: 1, x: 0, duration: 0.4, stagger: 0.06, ease: EASE.out, clearProps: "transform,opacity" });
        }
        if (newSources.length) {
          gsap.fromTo(newSources, { opacity: 0, y: 8, scale: 0.97 }, { opacity: 1, y: 0, scale: 1, duration: 0.45, stagger: 0.05, ease: EASE.out, clearProps: "transform,opacity" });
        }
      });
    },
    { dependencies: [queries.length, node.sources.length], scope: cardRef }
  );

  if (queries.length === 0 && node.sources.length === 0) return null;
  const done = queries.filter((q) => q.status === "done" || q.status === "error").length;

  return (
    <div ref={cardRef} className="mb-4 rounded-xl border border-white/60 bg-white/35 p-3">
      {queries.length > 0 && (
        <>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-gray-700">
            <Search size={12} className="text-accent" />
            Web research
            <span className="ml-auto font-mono text-[10px] font-normal tabular-nums text-gray-500">
              {done}/{queries.length} searches
            </span>
          </div>
          <ul className="space-y-1">
            {queries.map((q) => (
              <li key={q.query} className="live-query flex items-center gap-2 text-[11.5px]">
                {q.status === "running" ? (
                  <Loader2 size={12} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" />
                ) : q.status === "done" ? (
                  <Check size={12} className="shrink-0 text-status-stable" />
                ) : q.status === "error" ? (
                  <X size={12} className="shrink-0 text-status-error" />
                ) : (
                  <CircleDashed size={12} className="shrink-0 text-gray-400" />
                )}
                <span className={`min-w-0 flex-1 truncate ${q.status === "queued" ? "text-gray-500" : "text-gray-700"}`} title={q.query}>
                  {q.query}
                </span>
                {"found" in q && typeof q.found === "number" && (
                  <span className="shrink-0 font-mono text-[10px] text-gray-500">{q.found} found</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {node.sources.length > 0 && (
        <>
          <div className={`mb-2 text-[11px] font-semibold text-gray-700 ${queries.length ? "mt-3" : ""}`}>
            Sources <span className="font-normal text-gray-500">({node.sources.length})</span>
          </div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {node.sources.map((s) => (
              <SourceChip key={`${s.id}-${s.url}`} source={s} />
            ))}
          </div>
        </>
      )}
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

  // Follow the step writing right now unless the user picked one.
  const followed =
    (live.focus && steps.find((n) => base(n.id) === base(live.focus!) && n.status === "running")?.id) ??
    running[0]?.id ??
    steps[steps.length - 1]?.id;
  const selected = pinned && steps.some((n) => n.id === pinned) ? pinned : followed;
  const node = selected ? liveOf(live, selected) : undefined;
  const status = steps.find((n) => n.id === selected)?.status;
  const isLive = status === "running";

  // A finished step's live text is cleared; show its final output instead.
  const rawText = node?.text || (selected ? results[selected] ?? results[base(selected)] ?? "" : "");
  const text = useDeferredValue(rawText);
  const shown = useMemo(() => linkCitations(text, node?.sources ?? []), [text, node?.sources]);

  const now = useNow(isLive);
  const elapsed = !node?.startedAt
    ? undefined
    : node.endedAt
      ? node.endedAt - node.startedAt
      : isLive
        ? now - node.startedAt
        : undefined;
  const stepInfo = steps.find((n) => n.id === selected);

  // Stick to the bottom while text streams in, unless the reader scrolled up.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown, node?.searches.length, node?.sources.length]);
  useEffect(() => {
    stick.current = true;
  }, [selected]);

  if (steps.length === 0) {
    const missingKeys = health && !health.ready;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        {missingKeys ? (
          <>
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-status-pending/15 text-status-pending">
              <KeyRound size={18} />
            </div>
            <p className="text-[13px] font-medium text-gray-800">Add a model key to start</p>
            <p className="max-w-xs text-[12px] leading-relaxed text-gray-500">
              Put <code className="font-mono text-[11px]">GROQ_API_KEY</code> or{" "}
              <code className="font-mono text-[11px]">GEMINI_API_KEY</code> in <code className="font-mono text-[11px]">backend/.env</code> and
              restart the backend. With both, each agent falls back to the other provider.
            </p>
          </>
        ) : (
          <>
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/10 text-accent">
              <Radio size={18} />
            </div>
            <p className="text-[13px] font-medium text-gray-800">Watch agents work live</p>
            <p className="max-w-xs text-[12px] leading-relaxed text-gray-500">
              Run a workflow to see each agent plan, search the web and write its answer word by word.
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 gap-1 overflow-x-auto px-3 pb-2 pt-1" role="tablist" aria-label="Steps of this run">
        {steps.map((step) => {
          const active = step.id === selected;
          return (
            <button
              key={step.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setPinned(step.id === followed ? null : step.id)}
              className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                active
                  ? "border-accent/40 bg-accent/10 text-accent"
                  : "border-white/60 bg-white/40 text-gray-600 hover:bg-white/70"
              }`}
            >
              {step.status === "running" ? (
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-running/60 motion-reduce:animate-none" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-status-running" />
                </span>
              ) : (
                <span
                  className={`h-2 w-2 rounded-full ${
                    step.status === "completed"
                      ? "bg-status-stable"
                      : step.status === "error"
                        ? "bg-status-error"
                        : step.status === "pending"
                          ? "bg-status-pending"
                          : "bg-gray-400"
                  }`}
                />
              )}
              {label(step.id)}
            </button>
          );
        })}
        {pinned && (
          <button
            type="button"
            onClick={() => setPinned(null)}
            className="shrink-0 rounded-full px-2 py-1 text-[10.5px] text-gray-500 underline-offset-2 hover:underline"
          >
            Follow live
          </button>
        )}
      </div>

      {selected && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-y border-white/45 bg-white/15 px-3.5 py-2">
          <span className="text-[12px] font-semibold text-gray-800">{label(selected)}</span>
          <ProviderBadge model={node?.model} fellBack={node?.fellBack} />
          <span className="min-w-0 flex-1 truncate text-[11px] text-gray-500" title={node?.activity}>
            {isLive
              ? prettyActivity(node?.activity) ?? "Thinking"
              : status === "completed"
                ? "Done"
                : status === "pending"
                  ? stepInfo?.gated === false
                    ? "Waiting for the approval in this step"
                    : "Awaiting approval"
                  : status === "cancelled"
                    ? "Stopped"
                    : node?.activity ?? status}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-gray-500">{formatDuration(elapsed)}</span>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
        tabIndex={0}
        role="region"
        aria-label={selected ? `${label(selected)} output` : "Live output"}
      >
        {node && <ResearchCard node={node} />}
        {shown ? (
          <div className={isLive && node?.text ? "live-stream" : undefined}>
            <Markdown>{shown}</Markdown>
            {isLive && node?.text && <span className="live-caret" aria-hidden />}
          </div>
        ) : isLive ? (
          <div className="space-y-2 pt-1" role="status" aria-label="Thinking">
            <div className="live-shimmer h-2.5 w-11/12" />
            <div className="live-shimmer h-2.5 w-4/5" />
            <div className="live-shimmer h-2.5 w-2/3" />
          </div>
        ) : (
          <p className="text-[12px] text-gray-500">
            {status === "pending" ? "Waiting to start." : "No output from this step."}
          </p>
        )}
      </div>
    </div>
  );
}
