"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import AgentIcon from "@/components/AgentIcon";
import SideSheet from "@/components/SideSheet";
import AgentSettings, { isDirty, type AgentConfig, type McpToolInfo } from "@/components/agents/AgentSettings";
import { useScene } from "@/components/stage/Stage";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { AGENT_IDS, agentIntro, agentLabel, agentRole } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { gsap, prefersReducedMotion } from "@/lib/motion";
import { omit } from "@/lib/omit";
import { getStage, withStage } from "@/lib/stage/store";
import { screenShape, WORD_SHARE } from "@/lib/stage/screen";
import { fitWord } from "@/lib/stage/words";

const SHEET = 520;
const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;
const INERT = { inert: true };
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Every agent, one after the other: scrolling melts one icon into the next. */
export default function AgentsPage() {
  const [agents, setAgents] = useState<AgentConfig[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  // Edits are kept per agent, so looking at another agent does not lose them.
  const [drafts, setDrafts] = useState<Record<string, AgentConfig>>({});
  const [current, setCurrent] = useState(0);
  const [open, setOpen] = useState(false);
  const compact = useMediaQuery("(max-width: 900px)");

  const ids = useMemo(() => [...AGENT_IDS, ...(agents ?? []).map(({ id }) => id).filter((id) => !AGENT_IDS.includes(id))], [agents]);
  useScene({ name: "agents", ids });

  const load = useCallback(() => {
    setLoadError("");
    fetchJson<{ agents: AgentConfig[] }>("/agents", "Unable to load the agents")
      .then((data) => setAgents(data.agents))
      .catch((err) => setLoadError(reasonOf(err)));
  }, []);
  useEffect(() => {
    load();
    fetchJson<{ tools?: McpToolInfo[] }>("/mcp/tools", "")
      .then((data) => setTools(data.tools ?? []))
      .catch(() => {
        /* tools are optional: the settings say that none are connected */
      });
  }, [load]);

  const dirty = useMemo(() => new Set((agents ?? []).filter((agent) => drafts[agent.id] && isDirty(drafts[agent.id], agent)).map(({ id }) => id)), [agents, drafts]);
  // Leaving the site with unsaved edits asks first.
  useEffect(() => {
    if (dirty.size === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // --- Moving through them -------------------------------------------------
  const slides = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const place = useRef({ at: 0 });

  /** Puts words and texts where the scroll position says they are. */
  const draw = useCallback(() => {
    const { at } = place.current;
    const width = window.innerWidth;
    const still = prefersReducedMotion();
    const stage = getStage();
    if (stage) stage.agents.at = at;
    Array.from(words.current?.children ?? []).forEach((child, i) => {
      const el = child as HTMLElement;
      const off = i - at;
      const near = Math.abs(off) < 0.98;
      el.style.visibility = near ? "visible" : "hidden";
      (slides.current?.children[i]?.firstElementChild as HTMLElement | null)?.style.setProperty("opacity", String(clamp(1 - Math.abs(off) * 2.4, 0, 1)));
      if (!near) return;
      // Letters leave one after the other, condensed while they travel.
      el.style.setProperty("--k", still ? "1" : String(1 - Math.abs(off) * 1.2));
      Array.from(el.children).forEach((letter, j, { length }) => {
        const lag = off > 0 ? j / length : 1 - j / length;
        (letter as HTMLElement).style.transform = `translate3d(${off * width * (0.85 + lag * 0.8)}px,0,0)`;
      });
    });
  }, []);

  const fit = useCallback(() => {
    const room = words.current?.firstElementChild as HTMLElement | null;
    if (!room) return;
    const tallest = window.innerHeight * Math.min(0.28, WORD_SHARE[screenShape(window.innerWidth, window.innerHeight)]);
    Array.from(words.current!.children).forEach((el) => fitWord(el as HTMLElement, (el as HTMLElement).dataset.text!, (el as HTMLElement).clientWidth, tallest));
    draw();
  }, [draw]);

  useBeforePaint(() => {
    fit();
    void document.fonts.ready.then(fit);
    // Its width also changes when the settings open beside it.
    const observer = new ResizeObserver(fit);
    observer.observe(words.current!);
    observer.observe(words.current!.firstElementChild!);
    return () => observer.disconnect();
  }, [fit, ids]);

  const go = useCallback(
    (index: number, smooth = true) => {
      const el = slides.current;
      if (!el) return;
      el.scrollTo({ left: clamp(index, 0, ids.length - 1) * el.clientWidth, behavior: smooth && !prefersReducedMotion() ? "smooth" : "instant" });
    },
    [ids]
  );

  const onScroll = () => {
    const el = slides.current!;
    const at = el.scrollLeft / el.clientWidth;
    setCurrent(clamp(Math.round(at), 0, ids.length - 1));
    const stage = getStage();
    gsap.to(place.current, {
      at,
      duration: prefersReducedMotion() ? 0.01 : 0.45,
      ease: "power3.out",
      overwrite: true,
      onUpdate: () => {
        if (stage) stage.agents.spin = clamp((at - place.current.at) * 2.6, -1.1, 1.1);
        draw();
      },
    });
  };

  // Links to /agents?agent=coder open that agent's settings.
  useBeforePaint(() => {
    const wanted = new URLSearchParams(window.location.search).get("agent");
    const index = wanted ? AGENT_IDS.indexOf(wanted) : -1;
    if (index >= 0) {
      place.current.at = index;
      setCurrent(index);
      go(index, false);
      setOpen(true);
    }
    draw();
    // Stands ready before the points arrive.
    const cancel = withStage((stage) => Object.assign(stage.agents, { at: place.current.at, spin: 0 }));
    const letters = words.current?.children[Math.max(0, index)]?.querySelectorAll("b");
    if (letters && !prefersReducedMotion()) {
      gsap.fromTo(letters, { yPercent: 120, rotation: 6 }, { yPercent: 0, rotation: 0, duration: 1, delay: 0.3, ease: "expo.out", stagger: { each: 0.03, from: "center" } });
    }
    return cancel;
  }, []);

  // One turn of the wheel is one agent. (React's own listener is passive.)
  useEffect(() => {
    const el = slides.current!;
    let resting = 0;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.ctrlKey) return;
      // Short screens can have a scrollable description. Keep its actions reachable.
      const info = event.target instanceof Element && event.target.closest(".agent-info");
      if (info && info.scrollHeight > info.clientHeight) return;
      event.preventDefault();
      if (event.timeStamp < resting || Math.abs(event.deltaY) < 8) return;
      resting = event.timeStamp + 520;
      go(Math.round(el.scrollLeft / el.clientWidth) + Math.sign(event.deltaY));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [go]);

  // A mouse can throw it; fingers scroll it natively.
  const drag = useRef<{ x: number; left: number; last: number; speed: number } | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || event.button !== 0 || (event.target as Element).closest("a,button")) return;
    drag.current = { x: event.clientX, left: event.currentTarget.scrollLeft, last: event.clientX, speed: 0 };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.dataset.drag = "true";
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from) return;
    from.speed += (event.clientX - from.last - from.speed) * 0.5;
    from.last = event.clientX;
    event.currentTarget.scrollLeft = from.left - (event.clientX - from.x) * 1.4;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from) return;
    drag.current = null;
    const el = event.currentTarget;
    go(Math.round(el.scrollLeft / el.clientWidth - from.speed * 0.03));
    // Snapping would jump there; it comes back once the throw has landed.
    setTimeout(() => delete el.dataset.drag, 500);
  };

  // --- Settings ------------------------------------------------------------
  const id = ids[current];
  const saved = agents?.find((agent) => agent.id === id);
  const beside = open && !compact;
  useEffect(() => withStage((stage) => stage.room(0, beside ? SHEET + 14 : 0)), [beside]);
  useEffect(() => () => getStage()?.room(0, 0), []);

  return (
    <main className="on-field">
      <h1 className="sr-only">Agents</h1>
      <div ref={words} className="words" aria-hidden>
        {ids.map((one) => (
          <div key={one} className="word agent-word" data-text={agentLabel(one)}>
            {Array.from(agentLabel(one), (letter, i) => (
              <span key={i} className={letter === " " ? "l sp" : "l"}>
                {letter !== " " && <b>{letter}</b>}
              </span>
            ))}
          </div>
        ))}
      </div>
      <div data-anchor="icon" className="agent-icon" />

      <div
        ref={slides}
        className="agent-slides scene"
        role="region"
        aria-label="All agents, scroll sideways"
        tabIndex={0}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={(event) => {
          const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (!step || event.target !== event.currentTarget) return;
          event.preventDefault();
          go(current + step);
        }}
      >
        {ids.map((one, i) => {
          const { more, prompt } = agentIntro(one);
          const config = agents?.find((agent) => agent.id === one);
          return (
            <section key={one} className="agent-slide" aria-label={agentLabel(one)} {...(i === current ? {} : INERT)}>
              <div className="agent-info">
                <h2 className="sr-only">{agentLabel(one)}</h2>
                <p className="headline">{agentRole(one) ?? "An agent of your own"}</p>
                {more && <p className="mt-2 text-[17px] text-[var(--on-soft)]">{more}</p>}
                <div className="mt-5 flex flex-wrap gap-2.5">
                  {(config || agents === null) && one !== "orchestrator" && one !== "merger" && (
                    <button type="button" onClick={() => setOpen(true)} className="pill">
                      {dirty.has(one) ? "Unsaved settings" : "Settings"}
                    </button>
                  )}
                  {prompt && (
                    <Link href={`/?prompt=${encodeURIComponent(prompt)}`} className="pill pill-ghost">
                      Try a prompt
                    </Link>
                  )}
                </div>
              </div>
              <span className="agent-still" aria-hidden>
                <AgentIcon id={one} size={240} />
              </span>
            </section>
          );
        })}
      </div>

      <nav className="agent-nav scene" aria-label="Agents">
        <button type="button" className="disc" aria-label="Previous agent" disabled={current === 0} onClick={() => go(current - 1)}>
          <ArrowLeft size={19} strokeWidth={2.4} aria-hidden />
        </button>
        <div className="agent-index">
          {ids.map((one, i) => (
            <button
              key={one}
              type="button"
              aria-label={`${agentLabel(one)}${dirty.has(one) ? ", unsaved settings" : ""}`}
              title={agentLabel(one)}
              aria-current={i === current ? "true" : undefined}
              data-dirty={dirty.has(one)}
              onClick={() => go(i)}
            />
          ))}
        </div>
        <p role="status" className="agent-count tabular-nums">
          <span className="sr-only">{agentLabel(id)}, </span>
          {current + 1} of {ids.length}
        </p>
        <button type="button" className="disc" aria-label="Next agent" disabled={current === ids.length - 1} onClick={() => go(current + 1)}>
          <ArrowRight size={19} strokeWidth={2.4} aria-hidden />
        </button>
      </nav>

      <SideSheet key={compact ? "cover" : "beside"} open={open} onClose={() => setOpen(false)} side="right" beside={!compact} label={`${agentLabel(id)} settings`} width={compact ? 900 : SHEET}>
        <AgentSettings
          id={id}
          saved={saved}
          draft={drafts[id]}
          loading={agents === null}
          loadError={loadError}
          onRetry={load}
          tools={tools}
          onDraft={(draft) => setDrafts((all) => (draft ? { ...all, [id]: draft } : omit(all, id)))}
          onSaved={(updated) => {
            setAgents((all) => all?.map((agent) => (agent.id === updated.id ? updated : agent)) ?? null);
            setDrafts((all) => omit(all, updated.id));
          }}
          onClose={() => setOpen(false)}
        />
      </SideSheet>
    </main>
  );
}
