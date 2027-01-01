"use client";

import { useEffect, useRef } from "react";
import { Check, ChevronDown, CircleAlert, CircleDashed, ListOrdered, Pause, Play, RotateCcw, X } from "lucide-react";
import { namesOf, type Beat } from "@/lib/story";

interface TimelineProps {
  beats: Beat[];
  ahead: string[];
  at: number;
  replaying: boolean;
  onSelect: (index: number) => void;
  onReplay: () => void;
}

function stepLabel(beat: Beat) {
  if (beat.kind === "ask") return beat.decision === "approve" ? "Approved" : beat.decision === "deny" ? "Denied" : "Approval";
  if (beat.kind === "end" && beat.outcome === "completed") return "Result";
  return beat.word;
}

/** Each step is directly accessible. On narrow screens a native picker replaces the rail. */
export default function Timeline({ beats, ahead, at, replaying, onSelect, onReplay }: TimelineProps) {
  const rail = useRef<HTMLOListElement>(null);
  const last = beats.length - 1;
  const ended = beats[last]?.kind === "end";
  const replay = ended && last > 0;
  const label = replaying ? "Pause replay" : at === last ? "Replay" : "Play";
  const Icon = replaying ? Pause : at === last ? RotateCcw : Play;

  useEffect(() => {
    const el = rail.current;
    const row = el?.children[at] as HTMLElement | undefined;
    if (!el || !row) return;
    if (row.offsetTop < el.scrollTop) el.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = row.offsetTop + row.offsetHeight - el.clientHeight;
    }
  }, [at]);

  return (
    <nav className="timeline" aria-label="Run timeline">
      <div className="timeline-heading">
        <h2>Run steps</h2>
        <label className="step-picker">
          <ListOrdered size={17} aria-hidden />
          <select aria-label="Run step" value={at} onChange={(event) => onSelect(Number(event.target.value))}>
            {beats.map((beat, i) => (
              <option key={beat.key} value={i}>{i + 1}. {stepLabel(beat)}</option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden />
        </label>
        {replay && (
          <button className="replay" type="button" onClick={onReplay} aria-label={label} title={label}>
            <Icon size={14} aria-hidden />{label}
          </button>
        )}
      </div>
      <ol ref={rail}>
        {beats.map((beat, i) => {
          const interrupted = i === last - 1 && beat.kind !== "ask" && ended && beats[last].outcome !== "completed";
          const error = beat.outcome === "error" || beat.outcome === "cancelled" || interrupted;
          const skipped = beat.kind === "ask" && (beat.decision === "deny" || (!beat.decision && i !== last));
          const active = !ended && i === last;
          const waiting = active && beat.kind === "ask" && !beat.decision;
          return (
            <li key={beat.key}>
              <button type="button" aria-current={at === i ? "step" : undefined} onClick={() => onSelect(i)}
                title={beat.ids.length ? namesOf(beat.ids) : stepLabel(beat)}>
                {error || waiting ? <CircleAlert size={16} className={error ? "text-status-error-fg" : "text-status-pending-fg"} aria-hidden />
                  : skipped ? <X size={16} className="text-ink-muted" aria-hidden />
                  : active ? <CircleDashed size={16} className="text-accent-fg" aria-hidden />
                  : <Check size={16} className="text-status-stable-fg" aria-hidden />}
                <span>{stepLabel(beat)}</span>
              </button>
            </li>
          );
        })}
        {ahead.map((word, index) => (
          <li className="upcoming" key={index}>
            <CircleDashed size={16} aria-hidden />
            <span className="sr-only">Upcoming </span>{word === "Done" ? "Result" : word}
          </li>
        ))}
      </ol>
    </nav>
  );
}
