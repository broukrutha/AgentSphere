"use client";

// Shared motion system (GSAP). Rules every animation in the app follows:
//  - motion explains something (what started, what finished, where data goes);
//    nothing loops just for decoration;
//  - animate only transform, opacity and SVG strokes (never triggers layout),
//    never width/height/top/left;
//  - "out" easing for entrances: fast start, soft landing. Exits are shorter
//    than entrances, so closing something never feels slow;
//  - respect prefers-reduced-motion: users who ask for less motion get the
//    final state immediately (see MOTION_OK / REDUCED below);
//  - never put a CSS `transition: transform` on an element GSAP animates,
//    or the two fight each other frame by frame.
import gsap from "gsap";
import { useGSAP } from "@gsap/react";

gsap.registerPlugin(useGSAP);

export const EASE = {
  out: "expo.out",
  soft: "power3.out",
  spring: "back.out(1.6)",
  in: "power2.in",
  inOut: "power2.inOut",
} as const;

export const DURATION = {
  fast: 0.18,
  base: 0.45,
  slow: 0.8,
} as const;

/** gsap.matchMedia() conditions. */
export const MOTION_OK = "(prefers-reduced-motion: no-preference)";
export const REDUCED = "(prefers-reduced-motion: reduce)";

export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia(REDUCED).matches;

export { gsap, useGSAP };
