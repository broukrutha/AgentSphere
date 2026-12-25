"use client";

import { usePathname } from "next/navigation";
import { memo, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { provideStage, useStageView, withStage, type Act } from "@/lib/stage/store";
import type { Scene } from "@/lib/stage/stage";

/** The colour a page is on before the stage has loaded (and without it). */
function actOf(pathname: string): Act {
  if (pathname === "/" || pathname.startsWith("/workspace/")) return "home";
  return pathname === "/agents" ? "agents" : "page";
}

const Row = ({ text, from = 0 }: { text: string; from?: number }) => (
  <span className="row" data-row={text}>
    {Array.from(text, (character, i) => (
      <span key={i} className="l">
        <b style={{ "--i": from + i } as React.CSSProperties}>{character}</b>
      </span>
    ))}
  </span>
);

/**
 * Fields, words and particles. Everything in here belongs to lib/stage once it
 * has loaded, so React renders it a single time and never again.
 */
const Layers = memo(function Layers() {
  const fields = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fly = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void import("@/lib/stage/stage").then(({ createStage }) => {
      if (gone) return;
      const stage = createStage({
        fields: fields.current!,
        words: words.current!,
        mark: mark.current!,
        canvas: canvas.current!,
        fly: fly.current!,
      });
      provideStage(stage);
      stop = () => {
        provideStage(null);
        stage.destroy();
      };
    });
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  return (
    <div aria-hidden>
      <div ref={fields} className="grounds" />
      <div ref={words} className="words" />
      <div className="words">
        <div ref={mark} className="word mark">
          <Row text="Agent" />
          <Row text="Sphere" from={5} />
        </div>
      </div>
      <canvas ref={canvas} className="particles" />
      <div ref={fly} className="fly" />
    </div>
  );
});

/** Wraps the whole app; stays put while pages change in front of it. */
export default function StageRoot({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const act = useStageView((view) => view.act) ?? actOf(pathname);
  return (
    <div className="stage-root" data-act={act}>
      <Layers />
      {children}
    </div>
  );
}

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Puts a page's scene on the stage. Opening the page wipes its colour in;
 * later changes (its list has loaded) only move the points.
 */
export function useScene(scene: Scene): void {
  const key = JSON.stringify(scene);
  const opened = useRef(false);
  useBeforePaint(() => {
    const cut = opened.current;
    return withStage((stage) => {
      opened.current = true;
      stage.show(JSON.parse(key) as Scene, { cut });
    });
  }, [key]);
}
