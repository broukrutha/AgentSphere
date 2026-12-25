"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useScene } from "@/components/stage/Stage";
import { gsap, prefersReducedMotion } from "@/lib/motion";
import type { Scene } from "@/lib/stage/stage";
import { getStage } from "@/lib/stage/store";
import { fitWord } from "@/lib/stage/words";

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

interface StagePageProps {
  /** The page's title, set as wide as the page. */
  word: string;
  /** What the points form; they stand on the lower edge of the word. */
  scene: Extract<Scene, { name: "page" }>;
  intro: ReactNode;
  /** The page's main action, beside the intro. */
  action?: ReactNode;
  children?: ReactNode;
}

/** The frame of every page that is a list: giant title, points, then the list. */
export default function StagePage({ word, scene, intro, action, children }: StagePageProps) {
  useScene(scene);
  const title = useRef<HTMLSpanElement>(null);

  useBeforePaint(() => {
    const el = title.current!;
    const box = el.parentElement!;
    // Its CSS size is a guess that keeps the first paint close to this.
    const fit = () => fitWord(el, word, box.clientWidth, box.clientHeight / 1.02);
    fit();
    void document.fonts.ready.then(fit);
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    // On the very first page the title is already up; later ones rise with
    // the colour that wipes in.
    if (getStage() && !prefersReducedMotion()) {
      gsap.fromTo(el.querySelectorAll("b"), { yPercent: 118, rotation: 7 }, { yPercent: 0, rotation: 0, duration: 0.95, delay: 0.3, ease: "expo.out", stagger: { each: 0.035, from: "center" }, clearProps: "transform" });
      gsap.fromTo(el, { "--k": 0 }, { "--k": 1, duration: 1.2, delay: 0.35, ease: "elastic.out(1,.62)" });
    }
    return () => observer.disconnect();
  }, [word]);

  return (
    <main className={`page on-field ${scene.show === "scatter" || scene.show === "dust" ? "page--open" : ""}`}>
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
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-5">
          <div className="max-w-[46ch] text-[18px] leading-relaxed text-ink-soft [text-wrap:pretty]">{intro}</div>
          {action}
        </div>
        {children}
      </div>
    </main>
  );
}
