"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useScene } from "@/components/stage/Stage";
import { gsap, prefersReducedMotion } from "@/lib/motion";
import type { Scene } from "@/lib/stage/stage";
import { getStage } from "@/lib/stage/store";

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

interface StagePageProps {
  /** The title shares a line with the page visualization. */
  word: string;
  /** The data or icon shown beside the title. */
  scene: Extract<Scene, { name: "page" }>;
  intro: ReactNode;
  /** The page's main action, beside the intro. */
  action?: ReactNode;
  children?: ReactNode;
}

/** The shared heading and controls for the list pages. */
export default function StagePage({ word, scene, intro, action, children }: StagePageProps) {
  useScene(scene);
  const title = useRef<HTMLSpanElement>(null);

  useBeforePaint(() => {
    const el = title.current!;
    // On the very first page the title is already up; later ones rise with
    // the colour that wipes in.
    if (getStage() && !prefersReducedMotion()) {
      gsap.fromTo(el.querySelectorAll("b"), { yPercent: 118, rotation: 7 }, { yPercent: 0, rotation: 0, duration: 0.95, delay: 0.3, ease: "expo.out", stagger: { each: 0.035, from: "center" }, clearProps: "transform" });
      gsap.fromTo(el, { "--k": 0 }, { "--k": 1, duration: 1.2, delay: 0.35, ease: "elastic.out(1,.62)" });
    }
  }, [word]);

  return (
    <main className="page on-field">
      <h1 className="page-title">
        <span className="sr-only">{word}</span>
        <span ref={title} className="word page-word" aria-hidden>
          {Array.from(word, (letter, i) => (
            <span key={i} className={letter === " " ? "l sp" : "l"}>
              {letter !== " " && <b>{letter}</b>}
            </span>
          ))}
        </span>
      </h1>
      <div data-anchor="icon" className="page-art" />
      <div className="page-body scene">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div className="min-w-0 max-w-[62ch] text-[16px] leading-relaxed text-ink-soft [overflow-wrap:anywhere] [text-wrap:pretty]">{intro}</div>
          {action}
        </div>
        {children}
      </div>
    </main>
  );
}
