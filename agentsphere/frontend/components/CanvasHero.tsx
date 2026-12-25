"use client";

import { Fragment, useRef } from "react";
import { ArrowUpRight } from "lucide-react";
import AgentIcon from "./AgentIcon";
import { agentLabel } from "@/lib/agents";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motionGraph";

interface Example {
  title: string;
  prompt: string;
  /** Specialists this kind of prompt usually needs. */
  agents: string[];
}

const EXAMPLES: Example[] = [
  {
    title: "Research a market",
    prompt:
      "Research the current market for AI note-taking apps. Compare the top five on price, features and positioning, cite sources, and recommend where a new product could stand out.",
    agents: ["web_researcher", "strategist"],
  },
  {
    title: "Build a landing page",
    prompt:
      "Design and build a responsive landing page for a deploy-monitoring tool called Pulse, as a single HTML file. Then review it for accessibility and bugs.",
    agents: ["designer_architect", "coder", "qa_reviewer"],
  },
  {
    title: "Make sense of data",
    prompt:
      "Analyze the attached data. Find the three most important trends, explain what is driving each one, and draft a short summary email for the team.",
    agents: ["data_analyst", "communications"],
  },
];

const TITLE = "What should your agents work on?".split(" ");

// The specialists around the orchestrator, on an ellipse (viewBox 400 x 220).
const CENTER = { x: 200, y: 110 };
const RING = [
  "web_researcher",
  "designer_architect",
  "coder",
  "qa_reviewer",
  "communications",
  "data_analyst",
  "file_manager",
  "strategist",
].map((id, i, all) => {
  const angle = -Math.PI / 2 + ((i + 0.5) / all.length) * Math.PI * 2;
  return { id, x: Math.round(CENTER.x + Math.cos(angle) * 168), y: Math.round(CENTER.y + Math.sin(angle) * 84) };
});

/**
 * What an empty canvas shows: the orchestrator and the specialists it can
 * call, and prompts to start from. Pointing at an example sends packets to
 * the agents it would use, which is how a real run starts too.
 */
export default function CanvasHero({ ready, onPick }: { ready: boolean; onPick: (prompt: string) => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const artRef = useRef<HTMLDivElement>(null);

  // The words are in the server's HTML and rise with CSS, so they never wait
  // for scripts. The drawing does: CSS keeps it back until it can be drawn.
  const { contextSafe } = useGSAP(
    () => {
      const art = artRef.current;
      // Not on screen yet (another workspace is loading), or already drawn.
      if (!art || art.dataset.drawn || art.offsetParent === null) return;
      art.dataset.drawn = "true";
      const q = gsap.utils.selector(art);
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.set(q(".hero-packet"), { opacity: 0 });
        gsap
          .timeline()
          .from(q(".hero-hub"), { scale: 0, opacity: 0, duration: 0.6, ease: EASE.spring })
          .from(q(".hero-spoke"), { drawSVG: "0%", duration: 0.55, ease: EASE.inOut, stagger: 0.035 }, 0.15)
          .from(q(".hero-agent"), { scale: 0, opacity: 0, duration: 0.5, ease: EASE.spring, stagger: 0.035 }, 0.4);
      });
    },
    { scope: rootRef, dependencies: [ready] }
  );

  const signal = contextSafe((agents: string[]) => {
    const root = rootRef.current;
    if (!root) return;
    RING.forEach(({ id, x, y }) => {
      const on = agents.includes(id);
      root.querySelector(`[data-agent="${id}"]`)?.toggleAttribute("data-on", on);
      root.querySelector(`[data-spoke="${id}"]`)?.toggleAttribute("data-on", on);
      const packet = root.querySelector(`[data-packet="${id}"]`);
      gsap.killTweensOf(packet);
      if (!on || !window.matchMedia(MOTION_OK).matches) {
        gsap.set(packet, { opacity: 0 });
        return;
      }
      gsap
        .timeline({ delay: agents.indexOf(id) * 0.12 })
        .set(packet, { opacity: 1 })
        .fromTo(
          packet,
          { x: 0, y: 0 },
          { motionPath: { path: [{ x: 0, y: 0 }, { x: x - CENTER.x, y: y - CENTER.y }] }, duration: 0.55, ease: "power2.in" }
        )
        .set(packet, { opacity: 0 })
        .fromTo(
          root.querySelector(`[data-agent="${id}"]`),
          { scale: 1 },
          { scale: 1.16, duration: 0.16, yoyo: true, repeat: 1, ease: "power2.out" }
        );
    });
  });

  return (
    <div ref={rootRef} className="flex w-full max-w-[600px] flex-col items-center px-5 text-center">
      <div ref={artRef} className="hero-art relative aspect-[400/220] w-full max-w-[400px] max-sm:max-w-[320px] [@media(max-height:760px)]:hidden" aria-hidden>
        <svg viewBox="0 0 400 220" className="absolute inset-0 h-full w-full overflow-visible" fill="none">
          {RING.map(({ id, x, y }) => (
            <line
              key={id}
              data-spoke={id}
              x1={CENTER.x}
              y1={CENTER.y}
              x2={x}
              y2={y}
              strokeWidth={1.5}
              className="hero-spoke stroke-line-strong transition-[stroke] duration-300 data-[on]:stroke-accent"
            />
          ))}
          {RING.map(({ id }) => (
            <circle key={id} data-packet={id} cx={CENTER.x} cy={CENTER.y} r={4} opacity={0} className="hero-packet fill-accent" />
          ))}
        </svg>
        <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
          <div className="hero-hub flex h-14 w-14 items-center justify-center rounded-2xl bg-accent text-white">
            <AgentIcon id="orchestrator" size={24} />
          </div>
        </div>
        {RING.map(({ id, x, y }) => (
          <div
            key={id}
            className="absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: `${(x / 400) * 100}%`, top: `${(y / 220) * 100}%` }}
          >
            <div
              data-agent={id}
              title={agentLabel(id)}
              className="hero-agent flex h-10 w-10 items-center justify-center rounded-xl border border-line-strong bg-surface text-ink-muted transition-colors duration-300 data-[on]:border-accent data-[on]:text-accent-fg"
            >
              <AgentIcon id={id} size={17} />
            </div>
          </div>
        ))}
      </div>

      <h2 className="mt-7 text-balance text-[26px] font-semibold leading-tight tracking-tight text-ink max-sm:mt-5 max-sm:text-[22px]">
        {TITLE.map((word, i) => (
          <Fragment key={word}>
            <span className="hero-word">
              <span style={{ animationDelay: `${i * 45}ms` }}>{word}</span>
            </span>{" "}
          </Fragment>
        ))}
      </h2>
      <p data-reveal="up" className="mt-2.5 max-w-[46ch] text-[13px] leading-relaxed text-ink-muted">
        Describe a goal below. The orchestrator plans the steps and picks the agents, and you watch each one work.
      </p>

      <ul data-reveal="up" className="mt-6 grid w-full gap-2 sm:grid-cols-3 max-sm:mt-4">
        {EXAMPLES.map((example) => (
          <li key={example.title}>
            <button
              type="button"
              onClick={() => onPick(example.prompt)}
              onMouseEnter={() => signal(example.agents)}
              onMouseLeave={() => signal([])}
              onFocus={() => signal(example.agents)}
              onBlur={() => signal([])}
              className="group flex h-full w-full items-center justify-between gap-2 rounded-[11px] border border-line bg-surface px-3 py-2.5 text-left transition-colors hover:border-accent/60 sm:flex-col sm:items-start sm:gap-2.5"
            >
              <span className="flex w-full items-center justify-between gap-2 text-[13px] font-medium text-ink">
                {example.title}
                <ArrowUpRight size={14} className="shrink-0 text-ink-muted transition-colors group-hover:text-accent-fg max-sm:hidden" aria-hidden />
              </span>
              <span className="flex shrink-0 gap-1.5 text-ink-muted" title={example.agents.map(agentLabel).join(", ")}>
                {example.agents.map((id) => (
                  <AgentIcon key={id} id={id} size={14} />
                ))}
                <span className="sr-only">Uses {example.agents.map(agentLabel).join(", ")}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
