"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

// React 18 has no typed `inert` prop.
const INERT = { inert: "" } as Record<string, string>;

/**
 * Shows one panel at a time. The old one lifts away while the parts of the new
 * one (its direct children) rise into place.
 */
export default function Swap({ id, className, children }: { id: string; className?: string; children: ReactNode }) {
  const [shown, setShown] = useState(id);
  const [old, setOld] = useState<{ id: string; children: ReactNode } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const last = useRef(children);
  if (shown !== id) {
    setOld({ id: shown, children: last.current });
    setShown(id);
  }
  useEffect(() => {
    last.current = children;
  });

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const parts = root.current!.querySelectorAll("[data-panel=new] > *");
        gsap.from(parts, { y: 34, opacity: 0, duration: 0.7, delay: 0.2, stagger: 0.055, ease: EASE.out, clearProps: "transform,opacity" });
        const gone = root.current!.querySelector("[data-panel=old]");
        if (gone) gsap.to(gone, { y: -26, opacity: 0, duration: 0.2, ease: "power2.in", onComplete: () => setOld(null) });
      });
      mm.add("(prefers-reduced-motion: reduce)", () => setOld(null));
    },
    { dependencies: [id], scope: root }
  );

  return (
    <div ref={root} className={className}>
      {old && (
        <div key={old.id} data-panel="old" {...INERT} className="pointer-events-none absolute inset-x-0 bottom-0 max-md:bottom-auto max-md:top-0">
          {old.children}
        </div>
      )}
      <div key={id} data-panel="new">
        {children}
      </div>
    </div>
  );
}
