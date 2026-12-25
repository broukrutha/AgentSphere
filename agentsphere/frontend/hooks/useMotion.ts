"use client";

import type { RefObject } from "react";
import { DURATION, EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

// Page entrances ([data-reveal]) are pure CSS: see the Motion section of
// app/globals.css. This hook animates content that arrives after data loads.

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

      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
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
      return () => mm.revert();
    },
    { scope, dependencies }
  );
}
