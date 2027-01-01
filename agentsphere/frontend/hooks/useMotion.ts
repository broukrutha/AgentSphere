"use client";

import { useEffect, useRef, type RefObject } from "react";
import { DURATION, EASE, MOTION_OK, gsap, prefersReducedMotion, useGSAP } from "@/lib/motion";

// Page entrances ([data-reveal]) are pure CSS: see the Motion section of
// app/globals.css. These hooks animate content that changes after load.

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
            duration: DURATION.fast,
            ease: EASE.soft,
            stagger: { amount: 0.12 },
            clearProps: "transform,opacity",
            onStart: () => fresh.forEach((el) => (el.dataset.staggered = "1")),
          }
        );
      });
    },
    { scope, dependencies }
  );
}

/**
 * Rows that stay in a list glide to their new place when others leave or come
 * back, so a delete or a filter never makes the list jump. Call the returned
 * function right before the change; `dependencies` say when it has rendered.
 */
export function useGlide(scope: RefObject<HTMLElement | null>, selector: string, dependencies: unknown[]) {
  const before = useRef<Map<HTMLElement, number> | null>(null);
  // Relative to the list, so scrolling in between does not count as moving.
  const topOf = (el: HTMLElement) => el.getBoundingClientRect().top - (scope.current?.getBoundingClientRect().top ?? 0);
  const rows = () => gsap.utils.toArray<HTMLElement>(selector, scope.current).slice(0, 40);

  useGSAP(
    () => {
      const was = before.current;
      before.current = null;
      if (!was) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        rows().forEach((row) => {
          gsap.killTweensOf(row);
          gsap.set(row, { clearProps: "transform,opacity" });
          const from = was.get(row);
          if (from === undefined) {
            row.dataset.staggered = "1";
            gsap.from(row, { opacity: 0, duration: DURATION.base, ease: EASE.soft, clearProps: "opacity" });
          } else if (from !== topOf(row)) {
            gsap.from(row, { y: from - topOf(row), duration: DURATION.base, ease: EASE.out, clearProps: "transform" });
          }
        });
      });
    },
    { scope, dependencies }
  );

  return () => {
    before.current = new Map(rows().map((row) => [row, topOf(row)]));
  };
}

export interface IndicatorBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Slides `indicator` (an absolutely positioned highlight) under the child of
 * `container` marked data-active="true" whenever `activeKey` changes, so the
 * eye follows the selection instead of finding it again. Also keeps the
 * active item in view when the row scrolls.
 *
 * `memory` carries the last position across mounts (each page has its own nav).
 */
export function useSlidingIndicator(
  container: RefObject<HTMLElement | null>,
  indicator: RefObject<HTMLElement | null>,
  activeKey: string,
  memory?: { last: IndicatorBox | null }
) {
  const own = useRef<{ last: IndicatorBox | null }>({ last: null });

  useGSAP(
    () => {
      const row = container.current;
      const mark = indicator.current;
      if (!row || !mark) return;
      const store = memory ?? own.current;
      const active = row.querySelector<HTMLElement>('[data-active="true"]');
      if (!active) {
        gsap.set(mark, { opacity: 0 });
        store.last = null;
        return;
      }
      const target = boxOf(active);
      const still = prefersReducedMotion();
      if (row.scrollWidth > row.clientWidth) {
        row.scrollTo({
          left: Math.max(0, target.x - (row.clientWidth - target.width) / 2),
          behavior: store.last && !still ? "smooth" : "auto",
        });
      }
      gsap.killTweensOf(mark);
      if (still || !store.last) {
        gsap.set(mark, { opacity: 1, ...target });
      } else {
        gsap.fromTo(mark, { opacity: 1, ...store.last }, { ...target, duration: 0.5, ease: EASE.out });
      }
      store.last = target;
    },
    { dependencies: [activeKey], scope: container }
  );

  // Web fonts and new siblings move the active item: follow without animating.
  useEffect(() => {
    const row = container.current;
    const mark = indicator.current;
    if (!row || !mark) return;
    const observer = new ResizeObserver(() => {
      const active = row.querySelector<HTMLElement>('[data-active="true"]');
      if (!active || gsap.isTweening(mark)) return;
      const box = boxOf(active);
      gsap.set(mark, box);
      (memory ?? own.current).last = box;
    });
    observer.observe(row);
    row.querySelectorAll("[data-active]").forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, [activeKey, container, indicator, memory]);
}

function boxOf(el: HTMLElement): IndicatorBox {
  return { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
}
