"use client";

import { memo, useRef } from "react";
import { getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import type { EdgeState } from "@/lib/graphLayout";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motionGraph";

export type AgentEdge = Edge<{ state: EdgeState; depth: number }, "flow">;

const PACKETS = 3;

/**
 * A connection between two steps. It draws itself when the plan appears;
 * while the target runs, packets travel along it from the step that feeds it;
 * once the target is done the line stays lit, so the finished path is visible.
 */
function FlowEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<AgentEdge>) {
  const [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const state = data?.state ?? "idle";
  const groupRef = useRef<SVGGElement>(null);
  const progressRef = useRef<SVGPathElement>(null);
  const drawn = useRef(false);

  useGSAP(
    () => {
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from(groupRef.current, {
          opacity: 0,
          duration: 0.4,
          delay: 0.12 + Math.min(data?.depth ?? 0, 6) * 0.07,
          ease: "none",
          clearProps: "opacity",
        });
      });
    },
    { scope: groupRef }
  );

  useGSAP(
    () => {
      if (state === "idle") {
        drawn.current = false;
        return;
      }
      if (drawn.current) return;
      drawn.current = true;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.fromTo(
          progressRef.current,
          { drawSVG: "0%" },
          {
            drawSVG: "100%",
            duration: 0.7,
            ease: EASE.inOut,
            // DrawSVG leaves dashes measured for the current length behind; the
            // line grows and shrinks as cards change height or are dragged.
            onComplete: () => gsap.set(progressRef.current, { clearProps: "strokeDasharray,strokeDashoffset" }),
          }
        );
      });
    },
    { dependencies: [state], scope: groupRef }
  );

  // Packets follow the curve itself, so they stay on it when a card is dragged.
  useGSAP(
    () => {
      if (state !== "active") return;
      const packets = gsap.utils.toArray<SVGCircleElement>(".flow-packet", groupRef.current);
      gsap.matchMedia().add(MOTION_OK, () => {
        packets.forEach((packet, i) => {
          gsap
            .timeline({ repeat: -1, delay: 0.35 + i * 0.5 })
            .to(packet, { motionPath: { path }, duration: 1.5, ease: "sine.inOut" }, 0)
            .fromTo(packet, { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "none" }, 0)
            .to(packet, { opacity: 0, duration: 0.25, ease: "none" }, 1.25);
        });
      });
    },
    { dependencies: [state, path], scope: groupRef, revertOnUpdate: true }
  );

  return (
    <g ref={groupRef}>
      <path d={path} className="flow-edge" strokeDasharray={state === "idle" ? "4 5" : undefined} />
      {state !== "idle" && <path ref={progressRef} d={path} className="flow-edge-progress" data-state={state} />}
      {state === "active" &&
        Array.from({ length: PACKETS }, (_, i) => <circle key={i} r={3.5} className="flow-packet" opacity={0} />)}
    </g>
  );
}

export default memo(FlowEdge);
