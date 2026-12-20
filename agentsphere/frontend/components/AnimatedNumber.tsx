"use client";

import { useRef } from "react";
import { EASE, MOTION_OK, REDUCED, gsap, useGSAP } from "@/lib/motion";

interface AnimatedNumberProps {
  value: number;
  format?: (value: number) => string;
  className?: string;
}

const defaultFormat = (n: number) => Math.round(n).toLocaleString();

/** Counts smoothly from the previous value to the new one (e.g. token totals). */
export default function AnimatedNumber({ value, format = defaultFormat, className }: AnimatedNumberProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const tweened = useRef({ n: 0 });
  // React renders the first value once; afterwards GSAP owns the text, so
  // React never re-writes (and fights) the node on each update.
  const initialText = useRef(format(0)).current;

  useGSAP(
    () => {
      const el = ref.current;
      if (!el) return;
      const write = () => {
        el.textContent = format(tweened.current.n);
      };
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.to(tweened.current, { n: value, duration: 0.9, ease: EASE.out, onUpdate: write });
      });
      mm.add(REDUCED, () => {
        tweened.current.n = value;
        write();
      });
    },
    { dependencies: [value] }
  );

  return (
    <span ref={ref} className={className} suppressHydrationWarning>
      {initialText}
    </span>
  );
}
