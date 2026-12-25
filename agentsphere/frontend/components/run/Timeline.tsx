"use client";

import { useEffect, useRef } from "react";
import { Pause, Play, RotateCcw, Square } from "lucide-react";
import AnimatedNumber from "@/components/AnimatedNumber";
import { useNow } from "@/hooks/useTicker";
import { formatDuration, type LiveRun } from "@/lib/liveRun";
import { getStage, useStageView, withStage } from "@/lib/stage/store";
import type { Beat } from "@/lib/story";

interface TimelineProps {
  beats: Beat[];
  /** Words of the steps still to come. */
  ahead: string[];
  live: LiveRun;
  tokens: number | null;
  isRunning: boolean;
  onStop: () => void;
}

const LENGTHS = { plan: 3, step: 3, ask: 2.2, merge: 2.8, end: 4.4 };

/** The run from start to now. Drag it to look back; it never stops the run. */
export default function Timeline({ beats, ahead, live, tokens, isRunning, onStop }: TimelineProps) {
  const parts = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);
  const following = useStageView((view) => view.following);
  const playing = useStageView((view) => view.playing);
  const ended = beats[beats.length - 1]?.kind === "end";
  // The clock stands still while a question waits for you.
  const working = isRunning && live.phase === "running";
  const now = useNow(working);
  const elapsed = working && live.startedAt ? Math.max(0, now - live.startedAt) : live.elapsedMs;

  // Written straight to the page: this runs on every frame.
  useEffect(() => {
    let stop: (() => void) | undefined;
    const cancel = withStage((stage) => {
      stop = stage.watch(({ head, total, segments }) => {
        const bars = parts.current?.children;
        segments.forEach(({ start, length }, i) => {
          const share = Math.min(1, Math.max(0, (head - start) / length));
          (bars?.[i] as HTMLElement | undefined)?.style.setProperty("--p", (share * 100).toFixed(1));
        });
        const input = range.current;
        if (!input || total === 0) return;
        input.max = String(total);
        if (document.activeElement !== input || !input.matches(":active")) input.value = String(head);
      });
    });
    return () => {
      cancel();
      stop?.();
    };
  }, []);

  const toggle = () => {
    const stage = getStage();
    if (!stage) return;
    if (playing) stage.pause();
    else if (ended && range.current && Number(range.current.value) >= Number(range.current.max) - 0.05) stage.play(0);
    else stage.play();
  };
  const total = live.tokens ?? tokens;
  const atEnd = ended && !playing;

  return (
    <footer className="timeline">
      <button type="button" onClick={toggle} className="disc" aria-label={playing ? "Pause" : atEnd ? "Watch it again" : "Play"} title={playing ? "Pause" : atEnd ? "Watch it again" : "Play"}>
        {playing ? <Pause size={17} fill="currentColor" aria-hidden /> : atEnd ? <RotateCcw size={18} strokeWidth={2.4} aria-hidden /> : <Play size={17} fill="currentColor" aria-hidden />}
      </button>
      <div className="track">
        <div className="track-parts" aria-hidden ref={parts}>
          {beats.map((beat) => (
            <span key={beat.key} style={{ flex: LENGTHS[beat.kind] }}>
              <b>{beat.word}</b>
            </span>
          ))}
          {ahead.map((word, i) => (
            <span key={`${word}-${i}`} className="ahead" style={{ flex: LENGTHS.step }}>
              <b>{word}</b>
            </span>
          ))}
        </div>
        <input
          ref={range}
          type="range"
          min={0}
          max={1}
          step={0.001}
          defaultValue={0}
          aria-label="Run timeline"
          onPointerDown={() => getStage()?.grab(true)}
          onPointerUp={() => getStage()?.grab(false)}
          onPointerCancel={() => getStage()?.grab(false)}
          onInput={(event) => getStage()?.seek(Number(event.currentTarget.value))}
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 0.5 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -0.5 : 0;
            if (!step) return;
            event.preventDefault();
            getStage()?.seek(Number(event.currentTarget.value) + step);
          }}
        />
      </div>
      {isRunning && !following ? (
        <button type="button" onClick={() => getStage()?.toLive()} className="chip px-4">
          Back to live
        </button>
      ) : (
        <span className="flex shrink-0 items-baseline gap-3 text-[15px] font-semibold tabular-nums">
          {total ? (
            <span className="font-medium max-lg:hidden">
              <AnimatedNumber value={total} /> tokens
            </span>
          ) : null}
          {elapsed !== undefined && <span title="Time this run took">{formatDuration(elapsed)}</span>}
        </span>
      )}
      {isRunning && (
        <button type="button" onClick={onStop} title="Finished steps are kept" aria-label="Stop the run" className="chip px-4">
          <Square size={11} fill="currentColor" aria-hidden />
          Stop
        </button>
      )}
    </footer>
  );
}
