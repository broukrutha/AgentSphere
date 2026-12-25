"use client";

import { useCallback, useRef, type RefObject } from "react";
import { gsap, prefersReducedMotion, useGSAP } from "@/lib/motion";

interface Departure {
  tile: HTMLElement;
  welcome: HTMLElement;
  from: DOMRect;
  at: number;
}

/**
 * Starting a run turns the welcome's orchestrator into the first card of the
 * graph. Rather than cut from one to the other, its tile travels there, so it
 * is clear that they are the same thing.
 *
 * Call the returned function just before the run starts. The welcome is gone
 * by the time the card exists, so copies stand in for it.
 */
export function useHandoff(root: RefObject<HTMLElement | null>, arrived: boolean) {
  const departure = useRef<Departure | null>(null);

  const depart = useCallback(() => {
    const welcome = root.current?.querySelector<HTMLElement>(".hero-slot");
    const hub = welcome?.querySelector<HTMLElement>(".hero-hub");
    const from = hub?.getBoundingClientRect();
    // No hub on short screens, where the picture is hidden.
    if (!welcome || !hub || !from?.width || prefersReducedMotion()) return;
    departure.current = {
      tile: hub.cloneNode(true) as HTMLElement,
      welcome: welcome.cloneNode(true) as HTMLElement,
      from,
      at: performance.now(),
    };
  }, [root]);

  useGSAP(
    () => {
      const leaving = departure.current;
      const container = root.current;
      if (!arrived || !container) return;
      departure.current = null;
      // A run that never started must not send a tile across a later one.
      if (!leaving || performance.now() - leaving.at > 2000) return;

      const { tile, welcome, from } = leaving;
      const findTarget = () =>
        container.querySelector<HTMLElement>('.react-flow__node[data-id="orchestrator"] [data-tile]');
      let target: HTMLElement | null = null;

      const finish = () => {
        tile.remove();
        welcome.remove();
        if (target) target.style.opacity = "";
      };

      for (const copy of [tile, welcome]) {
        copy.setAttribute("aria-hidden", "true");
        copy.inert = true;
        container.append(copy);
      }
      // Copies would play their CSS entrance again.
      welcome.querySelectorAll<HTMLElement>("*").forEach((el) => (el.style.animation = "none"));
      gsap.set(welcome.querySelector(".hero-hub"), { opacity: 0 });
      gsap.set(tile, { clearProps: "all" });
      gsap.set(tile, { position: "absolute", left: 0, top: 0, zIndex: 20, pointerEvents: "none", transformOrigin: "0 0" });
      const size = tile.offsetWidth;

      const flight = { t: 0 };
      const place = () => {
        target ??= findTarget();
        const origin = container.getBoundingClientRect();
        // The card is still entering and the camera may move: aim every frame.
        const to = target?.getBoundingClientRect() ?? from;
        if (target) target.style.opacity = "0";
        const mix = gsap.utils.interpolate;
        gsap.set(tile, {
          x: mix(from.left, to.left, flight.t) - origin.left,
          y: mix(from.top, to.top, flight.t) - origin.top,
          scale: mix(from.width, to.width, flight.t) / size,
        });
      };
      place();
      gsap.to(welcome, { opacity: 0, duration: 0.25, ease: "power1.out" });
      gsap.to(flight, { t: 1, duration: 0.7, ease: "power3.inOut", onUpdate: place, onComplete: finish });
      return finish;
    },
    { dependencies: [arrived], scope: root }
  );

  return depart;
}
