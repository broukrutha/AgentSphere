"use client";

import type { RefObject } from "react";
import { DURATION, EASE, MOTION_OK, REDUCED, gsap, useGSAP } from "@/lib/motion";

type Direction = "up" | "down" | "left" | "right" | "fade";

const OFFSET: Record<Direction, { x: number; y: number }> = {
  up: { x: 0, y: 18 },
  down: { x: 0, y: -18 },
  left: { x: -24, y: 0 },
  right: { x: 24, y: 0 },
  fade: { x: 0, y: 0 },
};

function offsetFor(el: Element) {
  const dir = ((el as HTMLElement).dataset.reveal || "up") as Direction;
  return OFFSET[dir] ?? OFFSET.up;
}

/**
 * Staggered page entrance for every `[data-reveal="up|down|left|right|fade"]`
 * element inside `scope`. Server-rendered content is hidden before first
 * paint by the `.motion [data-reveal]` rule in globals.css (only when the
 * user allows motion), so nothing flashes before the animation starts.
 */
export function useReveal(scope: RefObject<HTMLElement | null>) {
  useGSAP(
    () => {
      const targets = gsap.utils
        .toArray<HTMLElement>("[data-reveal]", scope.current)
        .filter((el) => !el.hasAttribute("data-revealed"));
      if (!targets.length) return;

      const markDone = () => targets.forEach((el) => el.setAttribute("data-revealed", ""));
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.fromTo(
          targets,
          {
            opacity: 0,
            x: (_: number, el: Element) => offsetFor(el).x,
            y: (_: number, el: Element) => offsetFor(el).y,
            scale: 0.985,
          },
          {
            opacity: 1,
            x: 0,
            y: 0,
            scale: 1,
            duration: DURATION.slow,
            ease: EASE.out,
            stagger: 0.07,
            clearProps: "transform",
            onComplete: markDone,
          }
        );
      });
      mm.add(REDUCED, markDone);
    },
    { scope }
  );
}

/**
 * Stagger in elements matching `selector` that appear after data loads
 * (table rows, cards). Each element animates once; later re-renders leave it alone.
 */
export function useStaggerIn(
  scope: RefObject<HTMLElement | null>,
  selector: string,
  dependencies: unknown[]
) {
  useGSAP(
    () => {
      const fresh = gsap.utils
        .toArray<HTMLElement>(selector, scope.current)
        .filter((el) => !el.dataset.staggered);
      if (!fresh.length) return;

      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(
          fresh.slice(0, 40),
          { opacity: 0, y: 10 },
          {
            opacity: 1,
            y: 0,
            duration: DURATION.base,
            ease: EASE.soft,
            stagger: 0.035,
            clearProps: "transform,opacity",
            onStart: () => fresh.forEach((el) => (el.dataset.staggered = "1")),
          }
        );
      });
    },
    { scope, dependencies }
  );
}
