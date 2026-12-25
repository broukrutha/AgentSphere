"use client";

import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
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
  workspaceId?: string;
}

const label = (id: string) => {
  const parts = id.split("__");
  const baseName = parts[0].replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const repeat = parts[1] ? ` (${Number(parts[1]) + 1})` : "";
  return `${baseName}${repeat}`;
};

function liveOf(live: LiveRun, id: string): LiveNode | undefined {
  return live.nodes[id];
}

// A steady color per domain so the same site always gets the same avatar.
function domainHue(domain: string): number {
  let hash = 0;
  for (let i = 0; i < domain.length; i++) hash = (hash * 33 + domain.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function SourceChip({ source }: { source: SourceRef }) {
  const safeHref = isSafeHttpUrl(source.url) ? source.url : undefined;
  const domain =
    source.domain ||
    (() => {
      try {
        return new URL(source.url).hostname.replace(/^www\./, "");
      } catch {
        return "";
      }
    })();
  const hue = domainHue(domain);
  const inner = (
    <>
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-bold uppercase text-white"
        style={{ background: `hsl(${hue} 55% 32%)` }}
        aria-hidden="true"
      >
        {(domain || "?").charAt(0)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[11px] font-medium text-gray-800">{source.title}</span>
        <span className="block truncate font-mono text-[10px] text-gray-600">
          [{source.id}] {domain}
        </span>
      </span>
      {safeHref && (
        <>
          <ExternalLink
            size={11}
            aria-hidden="true"
            className="shrink-0 text-gray-600 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          />
          <span className="sr-only"> (opens in new tab)</span>
        </>
      )}
    </>
  );

  if (!safeHref) {
    return (
      <div
        title={source.title}
        className="live-source flex min-w-0 items-center gap-2 rounded-lg border border-white/60 bg-white/55 px-2 py-1.5"
      >
        {inner}
      </div>
    );
  }

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      title={source.title}
      className="live-source group flex min-w-0 items-center gap-2 rounded-lg border border-white/60 bg-white/55 px-2 py-1.5 transition-colors hover:border-accent/30 hover:bg-white/80"
    >
      {inner}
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
      if (items.length < shownQueries.current) shownQueries.current = 0;
      if (sources.length < shownSources.current) shownSources.current = 0;
      const newItems = items.slice(shownQueries.current);
      const newSources = sources.slice(shownSources.current);
      shownQueries.current = items.length;
      shownSources.current = sources.length;
      if (typeof window === "undefined" || !window.matchMedia(MOTION_OK).matches) return;
      if (newItems.length) {
        gsap.fromTo(
          newItems,
          { opacity: 0, x: -8 },
          { opacity: 1, x: 0, duration: 0.4, stagger: 0.06, ease: EASE.out, clearProps: "transform,opacity" }
        );
      }
      if (newSources.length) {
        gsap.fromTo(
          newSources,
          { opacity: 0, y: 8, scale: 0.97 },
          { opacity: 1, y: 0, scale: 1, duration: 0.45, stagger: 0.05, ease: EASE.out, clearProps: "transform,opacity" }
        );
      }
    },
    { dependencies: [queries.length, node.sources.length], scope: cardRef }
  );

  if (queries.length === 0 && node.sources.length === 0) return null;
  const done = queries.filter((q) => q.status === "done" || q.status === "error").length;

  return (
    <div ref={cardRef} className="mb-4 rounded-xl border border-white/60 bg-white/45 p-3">
      {queries.length > 0 && (
        <>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-gray-800">
            <Search size={12} className="text-violet-700" aria-hidden="true" />
            Web research
            <span className="ml-auto font-mono text-[10px] font-normal tabular-nums text-gray-600">
              {done}/{queries.length} searches
            </span>
          </div>
          <ul className="space-y-1">
            {queries.map((q) => (
              <li key={q.query} className="live-query flex items-center gap-2 text-[11.5px]">
                {q.status === "running" ? (
                  <Loader2 size={12} className="shrink-0 animate-spin text-violet-700 motion-reduce:animate-none" aria-hidden="true" />
                ) : q.status === "done" ? (
                  <Check size={12} className="shrink-0 text-[#047857]" aria-hidden="true" />
                ) : q.status === "error" ? (
                  <X size={12} className="shrink-0 text-[#b91c1c]" aria-hidden="true" />
                ) : (
                  <CircleDashed size={12} className="shrink-0 text-gray-600" aria-hidden="true" />
                )}
                <span className={`min-w-0 flex-1 truncate ${q.status === "queued" ? "text-gray-600" : "text-gray-800"}`} title={q.query}>
                  {q.query}
                </span>
                {"found" in q && typeof q.found === "number" && (
                  <span className="shrink-0 font-mono text-[10px] text-gray-600">{q.found} found</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {node.sources.length > 0 && (
        <>
          <div className={`mb-2 text-[11px] font-semibold text-gray-800 ${queries.length ? "mt-3" : ""}`}>
            Sources <span className="font-normal text-gray-600">({node.sources.length})</span>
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
export default function LiveView({ live, timeline, results, health, workspaceId }: LiveViewProps) {
  const [pinned, setPinned] = useState<string | null>(null);
  const uid = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelId = `${uid}-live-panel`;

  // Reset manual tab pin whenever switching workspaces or starting a new run.
  useEffect(() => {
    setPinned(null);
  }, [workspaceId, live.startedAt]);

  const steps = timeline.filter((n) => n.status !== "idle");
  const running = steps.filter((n) => n.status === "running");

  // Follow the step writing right now unless the user picked one.
  const followed =
    (live.focus && steps.find((n) => n.id === live.focus && n.status === "running")?.id) ??
    running[0]?.id ??
    steps[steps.length - 1]?.id;
  const selected = pinned && steps.some((n) => n.id === pinned) ? pinned : followed;
  const node = selected ? liveOf(live, selected) : undefined;
  const status = steps.find((n) => n.id === selected)?.status;
  const isLive = status === "running";

  // A finished step's live text is cleared; show its final output instead.
  const rawText = node?.text || (selected ? results[selected] ?? "" : "");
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

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (steps.length === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % steps.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + steps.length) % steps.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = steps.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextStep = steps[nextIndex];
    setPinned(nextStep.id);
    tabRefs.current[nextIndex]?.focus();
  };

  if (steps.length === 0) {
    const missingKeys = health && !health.ready;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        {missingKeys ? (
          <>
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-100 text-[#92400e]">
              <KeyRound size={18} aria-hidden="true" />
            </div>
            <p className="text-[13px] font-medium text-gray-800">Add a model key to start</p>
            <p className="max-w-xs text-[12px] leading-relaxed text-gray-600">
              Put <code className="font-mono text-[11px]">GROQ_API_KEY</code> or{" "}
              <code className="font-mono text-[11px]">GEMINI_API_KEY</code> in <code className="font-mono text-[11px]">backend/.env</code> and
              restart the backend. With both, each agent falls back to the other provider.
            </p>
          </>
        ) : (
          <>
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-violet-100 text-violet-700">
              <Radio size={18} aria-hidden="true" />
            </div>
            <p className="text-[13px] font-medium text-gray-800">Watch agents work live</p>
            <p className="max-w-xs text-[12px] leading-relaxed text-gray-600">
              Run a workflow to see each agent plan, search the web and write its answer word by word.
            </p>
          </>
        )}
      </div>
    );
  }

  const selectedTabId = selected ? `${uid}-tab-${selected}` : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 px-3 pb-2 pt-1">
        <div
          className="flex min-w-0 flex-1 gap-1 overflow-x-auto"
          role="tablist"
          aria-label="Steps of this run"
        >
          {steps.map((step, index) => {
            const active = step.id === selected;
            const tabId = `${uid}-tab-${step.id}`;
            return (
              <button
                key={step.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                id={tabId}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={panelId}
                tabIndex={active ? 0 : -1}
                onClick={() => setPinned(step.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
                className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  active
                    ? "border-violet-400 bg-violet-100 text-violet-700"
                    : "border-white/60 bg-white/40 text-gray-700 hover:bg-white/75"
                }`}
              >
                {step.status === "running" ? (
                  <span className="relative flex h-2 w-2" aria-hidden="true">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-violet-500/60 motion-reduce:animate-none" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-violet-700" />
                  </span>
                ) : (
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 rounded-full ${
                      step.status === "completed"
                        ? "bg-emerald-600"
                        : step.status === "error"
                          ? "bg-red-600"
                          : step.status === "pending"
                            ? "bg-amber-600"
                            : "bg-gray-500"
                    }`}
                  />
                )}
                {label(step.id)}
              </button>
            );
          })}
        </div>
        {pinned && (
          <button
            type="button"
            onClick={() => setPinned(null)}
            className="shrink-0 rounded-full border border-violet-200 bg-white/70 px-2.5 py-1 text-[11px] font-medium text-violet-700 transition-colors hover:bg-white"
          >
            Follow live
          </button>
        )}
      </div>

      {selected && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-y border-white/45 bg-white/20 px-3.5 py-2">
          <span className="text-[12px] font-semibold text-gray-800">{label(selected)}</span>
          <ProviderBadge model={node?.model} fellBack={node?.fellBack} />
          {status === "error" ? (
            <span className="min-w-0 flex-1 break-words text-[11px] font-medium text-[#b91c1c]">
              {node?.activity ?? "Failed"}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-[11px] text-gray-600" title={node?.activity}>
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
          )}
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-gray-600">{formatDuration(elapsed)}</span>
        </div>
      )}

      <div
        id={panelId}
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
        tabIndex={0}
        role="tabpanel"
        aria-labelledby={selectedTabId}
      >
        {node && <ResearchCard key={selected} node={node} />}
        {shown ? (
          <div className={isLive && node?.text ? "live-stream" : undefined}>
            <Markdown>{shown}</Markdown>
            {isLive && node?.text && (
              <div className="mt-2 flex items-center gap-1.5 text-[11px] text-violet-700" aria-live="off">
                <span className="live-caret font-mono text-[10.5px] font-medium">Streaming</span>
              </div>
            )}
          </div>
        ) : isLive ? (
          <div className="space-y-2 pt-1" role="status" aria-label="Thinking">
            <div className="live-shimmer h-2.5 w-11/12" />
            <div className="live-shimmer h-2.5 w-4/5" />
            <div className="live-shimmer h-2.5 w-2/3" />
          </div>
        ) : (
          <p className="text-[12px] text-gray-600">
            {status === "pending" ? "Waiting to start." : "No output from this step."}
          </p>
        )}
      </div>
    </div>
  );
}
