"use client";

import { useEffect, useRef, useState } from "react";
import { EASE, REDUCED, gsap, useGSAP } from "@/lib/motion";

interface AnimatedNumberProps {
  value: number;
  format?: (value: number) => string;
  className?: string;
}

const defaultFormat = (n: number) => Math.round(n).toLocaleString();

/** Counts smoothly from the previous value to the new one (e.g. token totals). */
export default function AnimatedNumber({ value, format = defaultFormat, className }: AnimatedNumberProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const tweened = useRef({ n: value });
  const formatRef = useRef(format);
  // React renders the first value once; afterwards GSAP owns the text, so
  // React never re-writes (and fights) the node on each update.
  const [initialText] = useState(() => format(value));

  useEffect(() => {
    formatRef.current = format;
    if (ref.current) {
      ref.current.textContent = format(tweened.current.n);
    }
  }, [format]);

  useEffect(() => {
    const target = tweened.current;
    return () => {
      gsap.killTweensOf(target);
    };
  }, []);

  useGSAP(
    () => {
      const el = ref.current;
      if (!el) return;
      const write = () => {
        el.textContent = formatRef.current(tweened.current.n);
      };
      if (typeof window === "undefined" || window.matchMedia(REDUCED).matches) {
        gsap.killTweensOf(tweened.current);
        tweened.current.n = value;
        write();
        return;
      }
      gsap.to(tweened.current, {
        n: value,
        duration: 0.9,
        ease: EASE.out,
        overwrite: "auto",
        onUpdate: write,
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
