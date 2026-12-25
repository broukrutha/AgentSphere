"use client";

// GSAP plugins used only by the run canvas. They live apart from lib/motion
// so the other pages do not download them.
import { DrawSVGPlugin } from "gsap/DrawSVGPlugin";
import { MotionPathPlugin } from "gsap/MotionPathPlugin";
import { ScrambleTextPlugin } from "gsap/ScrambleTextPlugin";
import { gsap } from "@/lib/motion";

gsap.registerPlugin(DrawSVGPlugin, MotionPathPlugin, ScrambleTextPlugin);

export * from "@/lib/motion";
