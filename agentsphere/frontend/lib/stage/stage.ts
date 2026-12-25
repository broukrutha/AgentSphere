// The stage behind every page: colour fields, giant words and the particles.
//
// GSAP only tweens a handful of numbers (the S, L and heat objects below); one
// frame function reads them and draws. A run is one GSAP timeline that grows
// while the agents work, so anything that already happened can be scrubbed.
import { SplitText } from "gsap/SplitText";
import { gsap } from "@/lib/motion";
import { CORE, GROUPS, createParticles, type Particles, type ShapeSpec } from "@/lib/stage/particles";
import { isCalm, onCalm, setView, type Act } from "@/lib/stage/store";
import { screenShape, WORD_SHARE, type ScreenShape } from "@/lib/stage/screen";
import { fitWord, letterElements } from "@/lib/stage/words";
import { TEAM_MAX, type Beat } from "@/lib/story";

gsap.registerPlugin(SplitText);

export type Scene =
  | { name: "home"; waiting?: boolean }
  | { name: "story" }
  | { name: "agents"; ids: string[] }
  | { name: "page"; show: "planets"; sizes: number[] }
  | { name: "page"; show: "plug" | "scatter" | "dust" }
  | { name: "page"; show: "bars"; bars: { height: number; hot: boolean }[] };

export interface Segment {
  beat: Beat;
  start: number;
  /** Seconds its entrance takes. */
  enter: number;
  length: number;
}

export interface Clock {
  head: number;
  total: number;
  segments: Segment[];
}

interface Point {
  x: number;
  y: number;
}

/** One arrangement of the points: a shape, where its groups sit and how it looks. */
interface Pose {
  spec: ShapeSpec;
  place: (put: Put) => void;
  dot: number;
  even?: number;
  grow?: number;
  noise?: number;
  /** 1 for the approval ring, which fills while you hold. */
  ring?: number;
  /** How strongly the pointer pushes points and turns the camera. */
  push: number;
  look?: number;
}

type Put = (group: number, x: number, y: number, z: number, scale: number, spin: number, tone: number[], alpha: number) => void;

interface Slot {
  offset: Float32Array;
  colour: Float32Array;
  spin: number[];
}

const TAU = Math.PI * 2;
const WHITE = [1, 1, 1];
const CORAL = [1, 0.373, 0.239];
const LENGTH = { plan: 3, step: 3, ask: 2.2, merge: 2.8, end: 4.4 };
const FULL = 150; // radius, in percent, at which a circle covers any screen

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v));
const slot = (): Slot => ({ offset: new Float32Array(GROUPS * 4), colour: new Float32Array(GROUPS * 4), spin: Array(GROUPS).fill(0) });
const all = <El extends Element = HTMLElement>(selector: string, within: ParentNode = document) =>
  Array.from(within.querySelectorAll<El>(selector));

export type Stage = ReturnType<typeof createStage>;

export function createStage(layers: { fields: HTMLElement; words: HTMLElement; mark: HTMLElement; canvas: HTMLCanvasElement; fly: HTMLElement }) {
  const { fields, words, mark, canvas, fly } = layers;
  const cleanup: (() => void)[] = [];
  const listen = <Name extends keyof WindowEventMap>(name: Name, on: (event: WindowEventMap[Name]) => void) => {
    window.addEventListener(name, on);
    cleanup.push(() => window.removeEventListener(name, on));
  };

  const phone = Math.min(window.innerWidth, window.innerHeight) < 600;
  const without = (missing: boolean) => document.documentElement.classList.toggle("no-gl", missing);
  let gl: Particles | null = createParticles(canvas, phone ? 11000 : 18000, () => {
    gl = null;
    without(true);
  });
  without(!gl);

  // --- Preferences ---------------------------------------------------------
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  let RM = reduce.matches;
  let calm = isCalm();
  const onReduce = () => (RM = reduce.matches);
  reduce.addEventListener("change", onReduce);
  cleanup.push(() => reduce.removeEventListener("change", onReduce), onCalm(() => (calm = isCalm())));
  /** Durations for things that move; fades keep theirs. */
  const D = (seconds: number) => (RM ? 0.01 : seconds);

  let ink = WHITE;
  const readInk = () => {
    ink = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim().split(/\s+/).map((v) => Number(v) / 255);
  };
  readInk();
  const theme = new MutationObserver(readInk);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  cleanup.push(() => theme.disconnect());

  // --- What GSAP tweens ----------------------------------------------------
  /** Everything about a run that has to rewind with it. */
  const RUN = { m: 0, orb: 0, seats: 1, r: 1, lab: 0, flow: 0, back: 0, core: 1, speed: 1, look: 1, grow: 0, alpha: 1, fill: 0 };
  const S = { ...RUN, gather: 0, squash: 1, spin: 0, noise: 0.03, fade: 0, mix: 1, wr: 0, wa: 0, hold: 0 };
  const heat = Array.from({ length: TEAM_MAX }, () => ({ heat: 0, en: 0, done: 0 }));
  /** Where things are, in the shader's units: y from -1 to 1, x scaled by the aspect. */
  const L = {
    hx: 0, hy: 0.25, homeR: 0.5, ux: 0.3, uy: 0.1, rx: 0.6, ry: 0.2, g: 0.16, core: 0.24, whole: 0.4,
    qx: 0.3, qy: -0.2, ringR: 0.4, sx: 0.3, sy: 0, sh: 1, ix: 0.4, iy: 0, ih: 0.6, iw: 1,
  };
  let sheetAspect = 1.4;
  const agents = { at: 0, spin: 0 };
  let T = 0;
  let waveAt: Point = { x: 0, y: 0 };

  // --- Layout --------------------------------------------------------------
  let W = 1, H = 1, asp = 1, density = 1, small = false, measured = false, scrolled = 0;
  let shape: ScreenShape = "wide";
  let maxDensity = 2;
  let drawnAt = "";
  const world = (x: number, y: number): Point => ({ x: ((x / W) * 2 - 1) * asp, y: 1 - (y / H) * 2 });
  const pixel = (x: number, y: number): Point => ({ x: ((x / asp + 1) / 2) * W, y: ((1 - y) / 2) * H });
  const anchor = (name: string) => {
    const box = document.querySelector(`[data-anchor="${name}"]`)?.getBoundingClientRect();
    return box && box.width > 0 ? box : null;
  };

  function layout(glide = false) {
    W = window.innerWidth;
    H = window.innerHeight;
    asp = W / H;
    shape = screenShape(W, H);
    small = shape === "tall";
    density = Math.min(window.devicePixelRatio || 1, maxDensity);
    const size = `${W} ${H} ${density}`;
    if (size !== drawnAt) gl?.resize(W, H, density);
    drawnAt = size;
    scrolled = window.scrollY;

    fitMark(mark.clientWidth);
    const room = document.querySelector<HTMLElement>('[data-anchor="room"]')?.clientWidth ?? W - 2 * mark.offsetLeft;
    story.segments.forEach(({ beat }) => fitBeat(beat, room));

    const to: Partial<typeof L> = {};
    const m = mark.getBoundingClientRect();
    if (m.width) Object.assign(to, named("h", world(m.left + m.width / 2, m.top + m.height / 2)), { homeR: Math.min(0.5, asp * 0.72) });
    const hub = anchor("hub");
    if (hub) {
      const middle = hub.left + hub.width / 2;
      const ring = anchor("ring") ?? hub;
      Object.assign(to, named("u", world(middle, hub.top + hub.height / 2)), named("q", world(middle, ring.top + ring.height / 2)), {
        rx: (hub.width / H) * 0.84,
        ry: small ? 0.15 : 0.21,
        g: Math.min(0.17, (hub.width / H) * 0.19),
        core: small ? 0.3 : 0.24,
        whole: small ? 0.26 : Math.min(0.44, (hub.width / H) * 0.6),
        ringR: small ? Math.min(0.27, asp * 0.58) : 0.4,
      });
    }
    const sheet = anchor("sheet");
    if (sheet) {
      sheetAspect = Math.round((sheet.width / sheet.height) * 100) / 100;
      Object.assign(to, named("s", world(sheet.left + sheet.width / 2, sheet.top + sheet.height / 2)), { sh: (sheet.height / H) * 2 });
    }
    const icon = anchor("icon");
    if (icon) {
      Object.assign(to, named("i", world(icon.left + icon.width / 2, icon.top + scrolled + icon.height / 2)), {
        ih: (icon.height / H) * 2,
        iw: (icon.width / H) * 2,
      });
    }
    gsap.killTweensOf(L);
    if (glide && measured && !RM) gsap.to(L, { ...to, duration: 0.7, ease: "power3.inOut" });
    else Object.assign(L, to);
    measured = true;

    tints.ask.forEach((el) => placeAt(el, pixel(to.qx ?? L.qx, to.qy ?? L.qy)));
    tints.done.forEach((el) => placeAt(el, pixel(to.ux ?? L.ux, to.uy ?? L.uy)));
  }
  const named = (key: string, { x, y }: Point) => ({ [`${key}x`]: x, [`${key}y`]: y });

  // --- Words ---------------------------------------------------------------
  const markLetters = all(".l", mark);
  function fitMark(room: number) {
    const rows = all(".row", mark);
    if (small) {
      mark.style.fontSize = "";
      rows.forEach((row) => fitWord(row, row.dataset.row!, room, H * 0.19, 78));
    } else {
      rows.forEach((row) => row.removeAttribute("style"));
      fitWord(mark, rows.map((row) => row.dataset.row).join(""), room, H * (shape === "flat" ? 0.3 : 0.42), 84);
    }
  }
  const beatWords = new Map<string, HTMLElement>();
  function fitBeat(beat: Beat, room: number) {
    const el = beatWords.get(beat.key);
    if (el) fitWord(el, beat.word, room, H * WORD_SHARE[shape]);
  }

  // --- Colour fields -------------------------------------------------------
  let ground: HTMLElement | null = null;
  /** The run's own colours (coral, violet), each with a ring that runs ahead. */
  const tint = (name: string) =>
    ["edge", "fill"].map((part) => Object.assign(document.createElement("i"), { className: `tint ${name}-${part}` }));
  const tints: Record<"ask" | "done", HTMLElement[]> = { ask: tint("ask"), done: tint("done") };
  const placeAt = (el: HTMLElement, { x, y }: Point) => {
    el.style.setProperty("--x", `${x}px`);
    el.style.setProperty("--y", `${y}px`);
  };
  const groundOf = (to: Scene) => (to.name === "home" ? "violet" : to.name === "agents" ? "ink" : "neutral");

  /** The next colour grows from where you clicked, with a thin ring of coral ahead of it. */
  function paintGround(to: Scene, from: Point | null) {
    const el = Object.assign(document.createElement("div"), { className: `ground ground-${groundOf(to)}` });
    const old = ground;
    ground = el;
    if (to.name === "story") {
      const parts = [...tints.ask, ...tints.done];
      // The page being covered keeps its colours until it is out of sight.
      if (old?.contains(parts[0])) old.append(...parts.map((part) => part.cloneNode()));
      el.append(...parts);
    }
    if (!from || !old) {
      fields.append(el);
      old?.remove();
      return;
    }
    const edge = Object.assign(document.createElement("i"), { className: "ground wipe-edge" });
    for (const layer of [edge, el]) {
      placeAt(layer, from);
      layer.style.setProperty("--r", "0");
    }
    fields.append(edge, el);
    const done = () => {
      el.style.setProperty("--r", String(FULL));
      old.remove();
      edge.remove();
    };
    if (RM) {
      gsap.fromTo(el, { opacity: 0, "--r": FULL }, { opacity: 1, duration: 0.3, onComplete: done });
      return;
    }
    gsap.to(edge, { "--r": FULL + 10, duration: 1, ease: "power3.inOut" });
    gsap.to(el, { "--r": FULL + 10, duration: 1, delay: 0.1, ease: "power3.inOut", onComplete: done });
    // What the next page holds waits until its colour is behind it.
    document.documentElement.classList.add("wiping");
    gsap.delayedCall(0.55, () => document.documentElement.classList.remove("wiping"));
  }

  // --- Poses ---------------------------------------------------------------
  const orbit = (k: number) => {
    const turn = S.orb + (k * TAU) / S.seats;
    const z = Math.sin(turn) * 0.62 * S.r;
    const q = (3 - z) / 3;
    return { x: L.ux * q + Math.cos(turn) * L.rx * S.r, y: L.uy * q - Math.sin(turn) * L.ry * S.r, z };
  };
  /** Icons give way as the team grows, so nine agents fit where five do. */
  const iconSize = (k: number, n: number) => L.g * Math.min(1, 6.5 / Math.max(1, n)) * (0.72 + 0.92 * heat[k].heat);
  const middleY = () => L.uy + L.core * S.r;
  const everyone = (put: Put, x: number, y: number, z: number, scale: number, spin: number, tone: number[], alpha = 1) => {
    for (let i = 0; i < GROUPS; i++) put(i, x, y, z, scale, spin, tone, alpha);
  };

  const POSES = {
    scatter: (tone = WHITE): Pose => ({
      spec: { kind: "scatter" },
      dot: 2.4,
      push: 1,
      place: (put) => everyone(put, 0, 0, 0, Math.max(1, asp / 1.6), T * 0.06, tone, tone === WHITE ? 1 : 0.55),
    }),
    sphere: (): Pose => ({
      spec: { kind: "sphere" },
      dot: 2.7,
      noise: S.noise,
      push: 1,
      place: (put) => {
        for (let i = 0; i < GROUPS; i++) put(i, L.hx, L.hy, 0, L.homeR * S.squash, (i < CORE ? T * 0.22 : -T * 0.3) + S.spin, WHITE, 1);
      },
    }),
    whole: (): Pose => ({
      spec: { kind: "sphere" },
      dot: 2.3,
      noise: 0.1,
      push: 0.6,
      place: (put) => {
        for (let i = 0; i < GROUPS; i++) put(i, L.ux, L.uy, 0, L.whole * (1 + 0.02 * Math.sin(T * 2)), i < CORE ? T * 0.5 : -T * 0.9, ink, 0.9);
      },
    }),
    team: (ids: string[]): Pose => ({
      spec: { kind: "team", ids },
      dot: 2.05,
      push: 0.3,
      place: (put) => {
        for (let i = 0; i < CORE; i++) {
          if (i >= ids.length) {
            put(i, L.ux, L.uy, 0, 0, 0, ink, 0);
            continue;
          }
          const { x, y, z } = orbit(i);
          const lit = Math.max(lerp(0.34, 0.72, heat[i].done), heat[i].heat);
          put(i, x, y, z, iconSize(i, ids.length), Math.sin(T * 0.8 + i) * 0.4 + (1 - S.r) * 6, ink, clamp(lit));
        }
        put(CORE, L.ux, middleY(), 0, L.g * 0.62 * S.core * (1 + 0.05 * Math.sin(T * 3)), T * 0.8, ink, 1);
      },
    }),
    ring: (): Pose => ({
      spec: { kind: "ring" },
      dot: 2.8,
      ring: 1,
      push: 0,
      place: (put) => everyone(put, L.qx, L.qy, 0, L.ringR * (1 + 0.012 * Math.sin(T * 9)), 0, WHITE),
    }),
    sheet: (): Pose => ({
      spec: { kind: "sheet", aspect: sheetAspect },
      dot: 2.6,
      even: 1,
      grow: S.grow,
      push: 0,
      look: 0,
      place: (put) => everyone(put, L.sx, L.sy, 0, L.sh, 0, WHITE),
    }),
    dust: (): Pose => ({
      spec: { kind: "dust" },
      dot: 2.2,
      push: 0.6,
      // It settles on the floor beside the text, or just above it on a phone.
      place: (put) => everyone(put, L.ux, small ? 0.3 : 0, 0, small ? 0.5 : 1, 0, ink, 0.6),
    }),
    icon: (id: string, tone: number[]): Pose => ({
      spec: { kind: "icon", id },
      dot: 2.5,
      push: 0.5,
      place: (put) => everyone(put, L.ix, pageY(), 0, L.ih / 2, Math.sin(T * 0.6) * 0.38 + agents.spin, tone),
    }),
    planets: (sizes: number[]): Pose => ({
      spec: { kind: "planets" },
      dot: 1.9,
      push: 0.5,
      noise: 0.03,
      place: (put) => {
        const n = Math.min(CORE, sizes.length);
        const most = Math.max(1, ...sizes);
        const step = L.iw / Math.max(3, n);
        for (let i = 0; i < CORE; i++) {
          const size = i < n ? Math.min(step * 0.52, L.ih * (0.14 + 0.26 * Math.sqrt(sizes[i] / most))) * (1 + 0.16 * heat[i].heat) : 0;
          const x = L.ix + (i - (Math.max(1, n) - 1) / 2) * step;
          put(i, x, pageY() + Math.sin(i * 2.1 + T * 0.35) * L.ih * 0.13, 0.12 * Math.cos(i * 1.7), size, T * (0.3 + 0.07 * i), ink, 0.62 + 0.38 * heat[i].heat);
        }
        put(CORE, 0, scrollShift(), -0.4, 1, T * 0.03, ink, 0.4);
      },
    }),
    bars: (bars: { height: number; hot: boolean }[]): Pose => ({
      spec: { kind: "bars", bars, aspect: Math.max(0.5, Math.round((L.iw / Math.max(0.01, L.ih)) * 20) / 20) },
      dot: 2.3,
      even: 0.7,
      push: 0.4,
      look: 0.35,
      place: (put) => everyone(put, L.ix, pageY(), 0, L.ih, 0, ink),
    }),
  };
  const scrollShift = () => (window.scrollY / H) * 2;
  const pageY = () => L.iy + scrollShift();

  // --- Scenes --------------------------------------------------------------
  let scene: Scene = { name: "home", waiting: true };
  /** The pose the last scene ended in, while the points fly out of it. */
  let leaving: Pose | null = null;
  let mixing: gsap.core.Tween | null = null;

  /** The two poses a scene is between, and how far along it is. */
  function posesOf(of: Scene): [Pose, Pose, number] {
    if (of.name === "home") return [POSES.scatter(), POSES.sphere(), S.gather];
    if (of.name === "story") {
      const at = clamp(S.m, 0, story.poses.length - 1);
      const from = Math.min(Math.floor(at), Math.max(0, story.poses.length - 2));
      const make = (index: number) => {
        const { name, team } = story.poses[index] ?? { name: "whole" as const, team: [] };
        return name === "team" ? POSES.team(team) : POSES[name]();
      };
      return [make(from), make(Math.min(from + 1, story.poses.length - 1)), at - from];
    }
    if (of.name === "agents") {
      const at = clamp(agents.at, 0, of.ids.length - 1);
      const from = Math.min(Math.floor(at), Math.max(0, of.ids.length - 2));
      const make = (index: number) => POSES.icon(of.ids[Math.min(index, of.ids.length - 1)] ?? "", WHITE);
      return [make(from), make(from + 1), at - from];
    }
    const pose =
      of.show === "planets" ? POSES.planets(of.sizes) : of.show === "bars" ? POSES.bars(of.bars) : of.show === "plug" ? POSES.icon("plug", ink) : of.show === "dust" ? POSES.dust() : POSES.scatter(ink);
    return [pose, pose, 0];
  }
  const restOf = (of: Scene): Pose => {
    const [from, to, t] = posesOf(of);
    return t < 0.5 ? from : to;
  };

  /**
   * Shows another scene: its colour grows from `from` (where you clicked) and
   * the points fly over. With `cut` only the points change, not the page.
   */
  function show(next: Scene, how: { from?: Point; duration?: number; cut?: boolean } = {}) {
    const first = !ground;
    const last = scene;
    const same = !first && last.name === "home" && next.name === "home";
    if (!first && !same) leaving = restOf(last);
    scene = next;
    layout();

    if (!how.cut && !same) paintGround(next, first ? null : (how.from ?? click ?? { x: W / 2, y: H / 2 }));
    if (leaving && !same) {
      mixing?.kill();
      S.mix = 0;
      mixing = gsap.to(S, { mix: 1, duration: D(how.duration ?? 1.5), ease: "power1.inOut", onComplete: () => void (leaving = null) });
    }
    if (S.fade < 1) gsap.to(S, { fade: 1, duration: 0.5 });
    if (next.name !== "story") heat.forEach((one) => gsap.set(one, { heat: 0 }));
    // Other scenes borrow some of its values; the timeline puts them back.
    else story.tl?.render(story.head, true, true);
    gsap.to(words, { opacity: next.name === "story" ? 1 : 0, duration: next.name === "story" ? 0.01 : 0.25, overwrite: true });
    if (next.name === "home") enterHome(next, first);
    else if (first) mark.style.visibility = "hidden";
    else if (last.name === "home" && !launching) leaveHome();
    publish();
  }

  let intro: gsap.core.Timeline | null = null;
  function leaveHome() {
    intro?.kill();
    intro = gsap.timeline({ onComplete: () => void (mark.style.visibility = "hidden") });
    intro.to(all("b", mark), RM ? { opacity: 0, duration: 0.15 } : { yPercent: -120, duration: 0.4, ease: "power3.in", stagger: { each: 0.012, from: "edges" } });
  }
  function enterHome(next: { waiting?: boolean }, first: boolean) {
    if (next.waiting) {
      S.gather = 0;
      mark.style.visibility = "hidden";
      return;
    }
    if (intro?.isActive() || (S.gather === 1 && mark.style.visibility === "visible" && !leaving)) return;
    intro?.kill();
    const letters = all("b", mark);
    const back = Boolean(leaving);
    gsap.set([mark, ...markLetters, ...letters], { clearProps: "transform,opacity" });
    mark.style.visibility = "visible";
    Object.assign(S, { squash: 1, spin: 0, noise: 0.03 });
    if (back) S.gather = 1;
    intro = gsap.timeline();
    if (RM) {
      S.gather = 1;
      return;
    }
    if (!back) intro.to(S, { gather: 1, duration: 2.1, ease: "power2.inOut" }, 0);
    intro
      .fromTo(S, { spin: -5 }, { spin: 0, duration: 3, ease: "expo.out" }, 0)
      .fromTo(S, { squash: back ? 1.25 : 1.5 }, { squash: 1, duration: 2.6, ease: "elastic.out(1,.55)" }, 0.5);
    // On the very first paint the letters are already up: CSS did that part.
    if (!first) {
      intro
        .fromTo(letters, { yPercent: 120, rotation: 9 }, { yPercent: 0, rotation: 0, duration: 1.1, ease: "expo.out", stagger: { each: 0.05, from: "center" } }, 0.15)
        .fromTo(mark, { "--k": -0.6 }, { "--k": 1, duration: 1.7, ease: "elastic.out(1,.55)" }, 0.35);
    }
  }

  // --- The run, as one timeline that grows ---------------------------------
  type PoseName = "whole" | "team" | "ring" | "sheet" | "dust";
  const story = {
    key: "",
    tl: null as gsap.core.Timeline | null,
    segments: [] as Segment[],
    poses: [] as { name: PoseName; team: string[] }[],
    /** Values at the end of the timeline so far: where the next tween starts. */
    ends: new Map<object, Record<string, number>>(),
    head: 0,
    playing: true,
    following: true,
    /** Waiting for the launch or a scene change to finish. */
    held: false,
    /** The timeline handle is being dragged. */
    grabbed: false,
    /** When the newest beat was added. */
    since: 0,
  };
  const total = () => {
    const last = story.segments[story.segments.length - 1];
    return last ? last.start + last.length : 0;
  };
  const isOpen = (segment: Segment | undefined) =>
    segment ? segment === story.segments[story.segments.length - 1] && segment.beat.kind !== "end" : false;

  /** How far the playhead may go: an unfinished beat never quite ends. */
  function edge(): number {
    const last = story.segments[story.segments.length - 1];
    if (!last) return 0;
    if (!isOpen(last)) return total();
    if (last.beat.kind === "ask") return last.start + 1.75;
    const age = (performance.now() - story.since) / 1000;
    return last.start + last.enter + (last.length - last.enter - 0.55) * (1 - Math.exp(-age / 9));
  }

  function tween<Target extends object>(target: Target, key: keyof Target & string, to: number, at: number, duration: number, ease = "none") {
    const ends = story.ends.get(target) ?? {};
    const from = ends[key] ?? (target === (S as object) ? (RUN as Record<string, number>)[key] : 0) ?? 0;
    story.ends.set(target, { ...ends, [key]: to });
    if (from === to) return;
    story.tl!.fromTo(target, { [key]: from }, { [key]: to, duration, ease, immediateRender: false }, at);
  }
  function goPose(name: PoseName, team: string[], at: number, duration: number) {
    const now = story.poses[story.poses.length - 1];
    if (now && now.name === name && now.team.join() === team.join()) return;
    story.poses.push({ name, team });
    if (now) tween(S, "m", story.poses.length - 1, at, D(duration), "power1.inOut");
  }
  function wave(at: number, strength: number, where: "u" | "q") {
    if (RM) return;
    story.tl!
      .set({}, { onComplete: () => void (waveAt = { x: L[`${where}x`], y: L[`${where}y`] }) }, at)
      .fromTo(S, { wr: 0 }, { wr: 3.4, duration: 1.5, ease: "power2.out", immediateRender: false }, at)
      .fromTo(S, { wa: strength }, { wa: 0, duration: 1.5, ease: "power1.in", immediateRender: false }, at);
  }
  function wipe(name: "ask" | "done", at: number, duration: number, away = false) {
    const [rim, fill] = tints[name];
    const one = (el: Element, start: number) =>
      RM
        ? story.tl!.fromTo(el, { "--r": FULL, opacity: away ? 1 : 0 }, { "--r": FULL, opacity: away ? 0 : 1, duration: 0.3, immediateRender: false }, at)
        : story.tl!.fromTo(el, { "--r": away ? FULL : 0 }, { "--r": away ? 0 : FULL, duration, ease: away ? "expo.inOut" : "power3.inOut", immediateRender: false }, start);
    one(rim, away ? at + 0.1 : at);
    one(fill, away ? at : at + 0.12);
  }
  function wordIn(beat: Beat, at: number) {
    const el = document.createElement("div");
    el.className = `word beat${beat.kind === "ask" || beat.outcome === "completed" ? " on-colour" : beat.outcome === "error" ? " failed" : ""}`;
    el.append(...letterElements(beat.word));
    words.append(el);
    beatWords.set(beat.key, el);
    fitBeat(beat, document.querySelector<HTMLElement>('[data-anchor="room"]')?.clientWidth ?? W - 40);
    const letters = all("b", el);
    const tl = story.tl!;
    tl.set(el, { visibility: "visible", immediateRender: false }, at);
    if (RM) tl.fromTo(letters, { opacity: 0 }, { opacity: 1, duration: 0.3, immediateRender: false }, at);
    else {
      tl.fromTo(letters, { yPercent: 118, rotation: 7 }, { yPercent: 0, rotation: 0, duration: 0.85, ease: "expo.out", stagger: { each: 0.035, from: "center" }, immediateRender: false }, at);
      tl.fromTo(el, { "--k": 0 }, { "--k": 1, duration: 1.15, ease: "elastic.out(1,.62)", immediateRender: false }, at + 0.05);
    }
  }
  function wordOut(beat: Beat, at: number) {
    const el = beatWords.get(beat.key);
    if (!el) return;
    const letters = all("b", el);
    if (RM) story.tl!.to(letters, { opacity: 0, duration: 0.15 }, at);
    else {
      story.tl!
        .fromTo(el, { "--k": 1 }, { "--k": 0, duration: 0.45, ease: "power3.in", immediateRender: false }, at)
        .fromTo(letters, { yPercent: 0 }, { yPercent: -118, duration: 0.4, ease: "power3.in", stagger: { each: 0.015, from: "edges" }, immediateRender: false }, at + 0.05);
    }
    story.tl!.set(el, { visibility: "hidden", immediateRender: false }, at + 0.56);
  }

  /** Turns the orbit the short way until these agents are at the front. */
  function bringForward(ids: string[], team: string[], at: number, duration: number) {
    const places = ids.map((id) => team.indexOf(id)).filter((k) => k >= 0);
    if (!places.length) return;
    const middle = places.reduce((sum, k) => sum + k, 0) / places.length;
    // The far end belongs to the core. Where somebody would stop right behind
    // it, one empty seat on the orbit moves them clear.
    const room = (seats: number) => Math.min(...team.map((_, k) => Math.abs(TAU / 2 - ((Math.abs(k - middle) * TAU) / seats))));
    const seats = room(team.length) > 0.5 || room(team.length + 1) < room(team.length) ? team.length : team.length + 1;
    tween(S, "seats", seats, at, D(duration), "power2.inOut");
    const now = story.ends.get(S)?.orb ?? 0;
    const want = Math.PI / 2 - (middle * TAU) / seats;
    let turn = (want - now) % TAU;
    if (turn > 0.01) turn -= TAU; // always onwards, in the order of the plan
    if (turn < -TAU + 0.01) turn = 0;
    tween(S, "orb", now + turn, at, D(duration), "back.inOut(1.15)");
  }

  function append(beat: Beat) {
    const tl = story.tl!;
    const previous = story.segments[story.segments.length - 1];
    const at = total();
    if (previous) leave(previous, beat, at);

    const pose = story.poses[story.poses.length - 1];
    let enter = 1;
    let extra = 0;
    // The plan has arrived: the sphere is cut into the agents it picked.
    const splits = beat.team.length > 0 && (beat.kind === "step" || beat.kind === "merge") && !(pose?.name === "team" && pose.team.join() === beat.team.join());
    if (splits) {
      const fromRing = pose?.name === "ring";
      goPose("team", beat.team, at, 1.5);
      if (!fromRing) {
        wave(at, 0.45, "u");
        extra = 0.8;
        tween(S, "r", 0.1, at - 0.01, 0.01);
        tween(S, "seats", beat.team.length, at - 0.01, 0.01);
        tween(S, "r", 1, at, D(1.7), "expo.out");
        tween(S, "orb", (story.ends.get(S)?.orb ?? 0) - TAU * 0.6, at, D(1.2), "power2.out");
      }
      tween(S, "lab", 1, at + (fromRing ? 1 : 1.3), 0.4);
      tween(S, "flow", 1, at + 0.9, 0.3);
    }

    if (beat.kind === "plan") {
      goPose("whole", [], at, 0);
      wordIn(beat, at + 0.1);
    } else if (beat.kind === "step") {
      wordIn(beat, at);
      bringForward(beat.ids, beat.team, at + (extra ? 1.05 : 0), 1.1);
      for (const id of beat.ids) {
        const one = heat[beat.team.indexOf(id)];
        if (!one) continue;
        tween(one, "heat", beat.ids.length > 2 ? 0.55 : beat.ids.length > 1 ? 0.8 : 1, at + extra + 0.15, D(0.8), "back.out(1.8)");
        tween(one, "en", 1, at + extra + 0.5, 0.5);
      }
      enter = 1.2 + extra;
    } else if (beat.kind === "ask") {
      // Time slows, the field turns coral and the run closes into one ring.
      wipe("ask", at, 1);
      goPose("ring", beat.team, at + 0.05, 1.3);
      tween(S, "fill", 0, at, 0.01);
      tween(S, "speed", 0.16, at, 0.5, "power2.out");
      tween(S, "lab", 0, at, 0.2);
      tween(S, "flow", 0, at, 0.2);
      wordIn(beat, at + 0.1);
      enter = 1.4;
    } else if (beat.kind === "merge") {
      // Everything the agents made streams back into the core.
      wordIn(beat, at);
      tween(S, "back", 1, at, 0.01);
      heat.slice(0, beat.team.length).forEach((one) => tween(one, "en", 1, at + 0.3, 0.6));
      tween(S, "core", 2, at + 0.3, D(1.2), "power2.out");
      tween(S, "r", 0.78, at + 0.2, D(1.2), "power2.inOut");
      tween(S, "orb", (story.ends.get(S)?.orb ?? 0) - TAU * 0.4, at, D(LENGTH.merge), "none");
    } else if (beat.outcome === "completed") {
      // The agents fall into the core; it lands as the sheet your result is on.
      tween(S, "lab", 0, at, 0.2);
      tween(S, "flow", 0, at + 0.2, 0.3);
      tween(S, "orb", (story.ends.get(S)?.orb ?? 0) - 2.6 * Math.PI, at, D(1), "power2.in");
      tween(S, "r", 0, at, D(0.95), "back.in(1.4)");
      wave(at + 0.95, 0.5, "u");
      wipe("done", at + 0.92, 1);
      goPose("sheet", [], at + 0.92, 1.45);
      tween(S, "look", 0, at + 0.9, 0.8);
      tween(S, "grow", 1, at + 2.15, D(0.6), "power2.inOut");
      tween(S, "alpha", 0, at + 2.9, 0.15);
      wordIn(beat, at + 0.95);
      enter = 3;
    } else {
      tween(S, "lab", 0, at, 0.2);
      tween(S, "flow", 0, at, 0.2);
      goPose("dust", [], at, 1.8);
      wordIn(beat, at + 0.35);
      enter = 1.6;
    }

    const segment: Segment = { beat, start: at, enter, length: LENGTH[beat.kind] + extra };
    story.segments.push(segment);
    tl.set({}, {}, at + segment.length); // the timeline always reaches the end of its last beat
    story.since = performance.now();
  }

  function leave({ beat }: Segment, next: Beat, at: number) {
    wordOut(beat, beat.kind === "ask" ? at : at - 0.45);
    if (beat.kind === "step") {
      for (const id of beat.ids) {
        const one = heat[beat.team.indexOf(id)];
        if (!one) continue;
        tween(one, "en", 0, at - 0.45, 0.35);
        // It keeps its place at the front when the question is about it.
        if (next.kind === "ask" && next.ids.includes(id)) continue;
        tween(one, "heat", 0, at - 0.1, D(0.6), "power2.inOut");
        tween(one, "done", 1, at - 0.1, 0.4);
      }
    } else if (beat.kind === "ask") {
      // Live, your own hold filled the ring; a replay fills it by itself.
      if (beat.decision !== "deny") tween(S, "fill", 1, at - 0.44, 0.42);
      wipe("ask", at + 0.1, 0.95, true);
      wave(at + 0.1, 0.7, "q");
      tween(S, "speed", 1, at, 0.4);
    } else if (beat.kind === "merge") {
      heat.slice(0, beat.team.length).forEach((one) => tween(one, "en", 0, at - 0.3, 0.3));
      if (next.kind === "end") tween(S, "back", 0, at + 0.6, 0.01);
    }
  }

  function resetStory(key: string) {
    story.tl?.kill();
    beatWords.forEach((el) => el.remove());
    beatWords.clear();
    Object.assign(story, { key, tl: gsap.timeline({ paused: true }), segments: [], poses: [], ends: new Map(), head: 0, playing: true, following: true });
    Object.assign(S, RUN, { hold: 0, wa: 0 });
    heat.forEach((one) => Object.assign(one, { heat: 0, en: 0, done: 0 }));
    [...tints.ask, ...tints.done].forEach((el) => {
      el.style.setProperty("--r", "0");
      el.style.opacity = "";
    });
  }

  /**
   * Tells a run. Call it again with the same key as the run goes on: new beats
   * are added at the end. A new key starts over; a run that was already going
   * (or finished) opens where it is now, not at its beginning.
   */
  function tell(key: string, beats: Beat[], fromStart = false) {
    const told = story.segments.map(({ beat }) => beat.key);
    const grown = key === story.key && told.every((name, i) => beats[i]?.key === name);
    if (!grown) resetStory(key);
    story.segments.forEach((segment, i) => (segment.beat = beats[i]));
    beats.slice(story.segments.length).forEach(append);
    if (!grown && !fromStart) {
      story.head = edge();
      story.tl!.time(story.head);
    }
    publish();
  }

  function advance(dt: number) {
    if (!story.tl || scene.name !== "story" || story.held) return;
    const end = edge();
    if (story.playing && !story.grabbed && story.head < end) {
      const behind = end - story.head;
      const rate = !story.following ? 1 : RM ? 6 : behind > 1.6 ? Math.min(6, 1 + (behind - 1.6) * 0.9) : 1;
      story.head = Math.min(end, story.head + dt * rate);
      if (story.head >= end - 0.02) story.following = true;
    }
    story.tl.time(story.head);
  }

  // --- What React sees -----------------------------------------------------
  function beatAt(head: number): number {
    let at = -1;
    story.segments.forEach((segment, i) => {
      if (head >= segment.start - 0.001) at = i;
    });
    return at;
  }
  function publish() {
    const index = beatAt(story.head);
    const segment = story.segments[index];
    if (S.hold === 1 && segment?.beat.kind !== "ask") S.hold = 0;
    let act: Act = scene.name === "story" ? "run" : scene.name === "page" ? "page" : scene.name;
    let revealed = false;
    if (scene.name === "story" && segment) {
      const into = story.head - segment.start;
      const after = story.segments[index - 1]?.beat.kind === "ask" && into < 0.4;
      if ((segment.beat.kind === "ask" && into > 0.3) || after) act = "ask";
      if (segment.beat.outcome === "completed") {
        // Once the violet has reached the text.
        if (into > 1.62) act = "done";
        revealed = into > 2.85;
      }
      if (story.held) act = "home";
    }
    setView({
      act,
      beat: scene.name === "story" && !story.held ? index : -1,
      live: story.following && isOpen(segment),
      following: story.following,
      playing: story.playing && (story.head < edge() - 0.02 || isOpen(story.segments[story.segments.length - 1])),
      revealed: revealed && scene.name === "story",
    });
  }

  // --- Pointer -------------------------------------------------------------
  const M = { x: 9, y: 9, on: 0, lx: 0, ly: 0 };
  const pointer: Point = { x: -999, y: -999 };
  let click: Point | null = null;
  const quick = (key: keyof typeof M, duration: number) => gsap.quickTo(M, key, { duration, ease: "power3" });
  const follow = { x: quick("x", 0.35), y: quick("y", 0.35), lx: quick("lx", 1.1), ly: quick("ly", 1.1), on: quick("on", 0.5) };
  listen("pointermove", (event) => {
    if (event.pointerType !== "mouse") return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    const at = world(pointer.x, pointer.y);
    if (M.x > 8) gsap.set(M, at);
    follow.x(at.x);
    follow.y(at.y);
    follow.on(1);
    follow.lx((pointer.x / W) * 2 - 1);
    follow.ly((pointer.y / H) * 2 - 1);
  });
  listen("pointerdown", (event) => void (click = { x: event.clientX, y: event.clientY }));
  // A page opened from the keyboard grows from the control that opened it.
  listen("keydown", () => {
    const box = document.activeElement?.getBoundingClientRect();
    click = box?.width && box.width < W ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  });
  const onLeave = () => {
    follow.on(0);
    follow.lx(0);
    follow.ly(0);
  };
  document.documentElement.addEventListener("pointerleave", onLeave);
  cleanup.push(() => document.documentElement.removeEventListener("pointerleave", onLeave));

  // --- One frame -----------------------------------------------------------
  const slots = [slot(), slot()];
  const extras = new Float32Array(GROUPS * 4);
  const ends = new Float32Array(GROUPS * 4);
  const boost = markLetters.map(() => 0);
  const watchers = new Set<(clock: Clock) => void>();
  let tags: { names: HTMLElement[]; path: SVGPathElement | null } = { names: [], path: null };
  let signature = NaN;
  let last = gsap.ticker.time;
  let slow = 0, frames = 0, skip = false;

  function placeInto(target: Slot, pose: Pose) {
    pose.place((group, x, y, z, scale, spin, tone, alpha) => {
      target.offset.set([x, y, z, scale], group * 4);
      target.colour.set([tone[0], tone[1], tone[2], alpha], group * 4);
      target.spin[group] = spin;
    });
  }

  function frame(time: number) {
    const dt = Math.min(0.05, time - last);
    last = time;
    frames++;
    adapt(dt);
    const still = RM || calm;
    if (!still) T += dt * (scene.name === "story" ? S.speed : 1);
    advance(dt);
    if (scene.name === "story") publish();
    if (scene.name === "home" && !leaving && !small && !still) stretchMark();
    placeTags();
    if (watchers.size) {
      const clock = { head: story.head, total: total(), segments: story.segments };
      watchers.forEach((watch) => watch(clock));
    }
    if (!gl?.ready || (skip && frames % 2)) return;

    let [from, to, t] = posesOf(scene);
    if (leaving) [from, to, t] = [leaving, restOf(scene), S.mix];
    const alpha = S.fade * (scene.name === "story" ? (leaving ? Math.max(S.alpha, 1 - S.mix) : S.alpha) : 1);
    placeInto(slots[0], from);
    placeInto(slots[1], to);
    // With nothing drifting, a frame like the last one need not be drawn again.
    if (still) {
      const now =
        t + alpha * 3 + S.wa + S.hold * 5 + S.grow + scrollShift() + to.dot + slots[1].offset.reduce((sum, v, i) => sum + v * (i + 1), 0) + slots[1].colour.reduce((sum, v, i) => sum + v * i, 0) + heat.reduce((sum, one) => sum + one.en, 0) + W * H;
      if (now === signature) return;
      signature = now;
    }
    gl.clear();
    if (alpha < 0.003) return;

    for (let i = 0; i < GROUPS; i++) {
      extras.set([slots[0].spin[i], slots[1].spin[i], i < TEAM_MAX ? heat[i].en : 0, 0], i * 4);
      if (i < TEAM_MAX) {
        const place = orbit(i);
        ends.set([place.x, place.y, place.z, 0], i * 4);
      }
    }
    ends.set([L.ux, middleY(), 0, 0], CORE * 4);
    const both = (key: "dot" | "even" | "push" | "look", other = 0) => lerp(from[key] ?? other, to[key] ?? other, t);
    const unit = (H / 800) * density * (small ? 0.8 : 1);
    const grown = Math.max(from.grow ?? 0, to.grow ?? 0);
    const sheetDot = (((L.sh * H) / 2) / Math.sqrt(gl.count / sheetAspect)) * 1.75 * density;
    const look = both("look", 1) * (scene.name === "story" ? S.look : 1);
    gl.draw(gl.shape(from.spec), gl.shape(to.spec), {
      T,
      t,
      asp,
      alpha,
      px: lerp(both("dot") * unit, sheetDot, grown),
      swirl: still ? 0 : 1,
      noiseA: from.noise ?? 0,
      noiseB: to.noise ?? 0,
      hold: Math.max(S.hold, S.fill),
      ringA: from.ring ?? 0,
      ringB: to.ring ?? 0,
      even: both("even"),
      flow: leaving || scene.name !== "story" ? 0 : S.flow,
      back: S.back,
      oa: slots[0].offset,
      ob: slots[1].offset,
      ca: slots[0].colour,
      cb: slots[1].colour,
      fp: ends,
      ex: extras,
      hot: CORAL,
      wave: [S.wr, still ? 0 : S.wa, 0, 0],
      wo: [waveAt.x, waveAt.y],
      mouse: [M.x, M.y, still ? 0 : M.on * both("push")],
      look: still ? [0, 0] : [M.lx * look * 0.22, M.ly * look * 0.14],
    });
  }

  /** A slow GPU gets fewer pixels first, then every other frame. */
  function adapt(dt: number) {
    if (frames < 90 || document.hidden) return;
    slow = lerp(slow, dt, 0.03);
    if (slow < 0.03) return;
    if (density > 1) {
      maxDensity = 1;
      layout();
    } else skip = true;
    slow = 0;
    frames = 0;
  }

  /** Letters near the pointer grow wider and the others make room. */
  function stretchMark() {
    const wants = markLetters.map((el) => {
      const box = el.getBoundingClientRect();
      const far = Math.hypot((box.left + box.width / 2 - pointer.x) / (W * 0.13), (box.top + box.height / 2 - pointer.y) / (H * 0.3));
      return 38 * Math.exp(-far * far) * M.on;
    });
    const mean = wants.reduce((a, b) => a + b, 0) / wants.length;
    markLetters.forEach((el, i) => {
      const next = boost[i] + (wants[i] - mean - boost[i]) * 0.14;
      if (Math.abs(next - boost[i]) < 0.005) return;
      boost[i] = next;
      el.style.setProperty("--b", next.toFixed(2));
    });
  }

  /** Names under the icons, and the dotted path they travel on. */
  function placeTags() {
    const { names, path } = tags;
    if (!names.length && !path) return;
    const shown = scene.name === "story" ? S.lab * (leaving ? S.mix : 1) : 0;
    const cy = Math.cos(M.ly * S.look * 0.14), sy = Math.sin(M.ly * S.look * 0.14);
    const cx = Math.cos(M.lx * S.look * 0.22), sx = Math.sin(M.lx * S.look * 0.22);
    const onScreen = ({ x, y, z }: { x: number; y: number; z: number }) => {
      const X = x * cx + z * sx, Z0 = z * cx - x * sx, Y = y * cy - Z0 * sy, Z = Z0 * cy + y * sy, k = 3 / (3 - Z);
      return { x: (((X * k) / asp + 1) / 2) * W, y: ((1 - Y * k) / 2) * H, z: Z };
    };
    if (path) {
      path.style.opacity = String(small && !gl ? 0 : shown * 0.55);
      if (shown > 0.01) {
        let d = "";
        for (let i = 0; i <= 72; i++) {
          const at = onScreen(orbitAt((i / 72) * TAU));
          d += `${i ? "L" : "M"}${at.x.toFixed(1)} ${at.y.toFixed(1)}`;
        }
        path.setAttribute("d", d);
        path.style.strokeDashoffset = String((S.orb * L.rx * H) / 2);
      }
    }
    const icons = names.map((_, i) => {
      const at = onScreen(orbit(i));
      return { ...at, r: ((iconSize(i, names.length) * H) / 2) * (3 / (3 - at.z)) };
    });
    names.forEach((el, i) => {
      const place = orbit(i);
      const at = onScreen({ ...place, y: place.y - (gl ? iconSize(i, names.length) * 1.12 : -0.03) });
      // A name behind a bigger icon gives way to it.
      const free = Math.min(...icons.map((other, k) => (k === i || other.z <= icons[i].z ? 1 : clamp((Math.hypot(other.x - at.x, other.y - at.y - 14) - other.r - 18) / 24))));
      const opacity = small ? 0 : !gl ? shown : shown * free * lerp(0.75, 1, clamp((at.z + 0.5) / 0.7)) * (1 - clamp(heat[i].heat * 1.5));
      el.style.transform = `translate(${at.x.toFixed(1)}px,${at.y.toFixed(1)}px) translate(-50%,0)`;
      el.style.opacity = opacity.toFixed(3);
    });
  }
  const orbitAt = (turn: number) => {
    const z = Math.sin(turn) * 0.62 * S.r;
    const q = (3 - z) / 3;
    return { x: L.ux * q + Math.cos(turn) * L.rx * S.r, y: L.uy * q - Math.sin(turn) * L.ry * S.r, z };
  };

  // --- Launch --------------------------------------------------------------
  let launching: gsap.core.Timeline | null = null;

  /**
   * The prompt breaks into letters that fall into the sphere, the sphere
   * collapses and the run opens out of it. The real form is gone by then (the
   * run has started), so a copy stands in for it.
   */
  function launch(composer: HTMLElement, text: string) {
    launching?.progress(1);
    intro?.progress(1);
    const field = composer.querySelector("textarea");
    const box = composer.getBoundingClientRect();
    const copy = composer.cloneNode(true) as HTMLElement;
    copy.inert = true;
    copy.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"));
    copy.querySelectorAll("textarea").forEach((el) => ((el as HTMLTextAreaElement).value = ""));
    copy.querySelectorAll("textarea").forEach((el) => el.removeAttribute("placeholder"));
    Object.assign(copy.style, { position: "absolute", margin: "0", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px` });
    copy.classList.add("copy");

    const line = document.createElement("div");
    const place = field!.getBoundingClientRect();
    line.textContent = text.length > 180 ? `${text.slice(0, 180)}…` : text;
    line.className = "flying";
    Object.assign(line.style, { left: `${place.left}px`, top: `${place.top}px`, width: `${place.width}px`, padding: getComputedStyle(field!).padding });
    fly.replaceChildren(copy, line);

    const boom = 1.26;
    const tl = gsap.timeline({
      onComplete: () => {
        fly.replaceChildren();
        mark.style.visibility = "hidden";
        Object.assign(S, { squash: 1, spin: 0, noise: 0.03 });
        launching = null;
      },
    });
    launching = tl;
    story.held = true;
    const parts = Array.from(copy.children).filter((el) => !el.matches("[data-bar]"));
    tl.to(parts, { opacity: 0, y: RM ? 0 : 24, duration: 0.3, ease: "power2.in", stagger: 0.04 }, 0);
    const bar = copy.querySelector("[data-bar]");
    if (RM) tl.to([bar, line], { opacity: 0, duration: 0.3 }, 0);
    else {
      tl.fromTo(bar, { clipPath: "inset(0% 0% 0% 0% round 20px)" }, { clipPath: "inset(49% 50% 49% 50% round 20px)", duration: 0.55, ease: "expo.inOut" }, 0.12);
      tl.to(bar, { opacity: 0, duration: 0.01 }, 0.68);
      const letters = new SplitText(line, { type: "words,chars", aria: "none" }).chars as HTMLElement[];
      const target = pixel(L.hx, L.hy);
      letters.forEach((letter, i) => {
        const at = letter.getBoundingClientRect();
        const s = (i / letters.length) * 0.42;
        tl.to(letter, { x: target.x - at.left - at.width / 2, duration: 0.72, ease: "power2.in" }, s)
          .to(letter, { y: target.y - at.top - at.height / 2, duration: 0.72, ease: "back.in(1.5)" }, s)
          .to(letter, { rotation: (i % 2 ? 1 : -1) * (90 + ((i * 13) % 160)), scale: 1.9, duration: 0.5, ease: "power1.in" }, s)
          .to(letter, { color: "#ffffff", duration: 0.16 }, s + 0.08)
          .to(letter, { scale: 0, duration: 0.2, ease: "power2.in" }, s + 0.52);
      });
      tl.to(S, { squash: 1.12, duration: 0.6, ease: "power2.out" }, 0.2)
        .to(S, { squash: 0.5, duration: 0.42, ease: "back.in(2.2)" }, 0.85)
        .to(S, { noise: 0.2, duration: 0.8, ease: "power2.in" }, 0.25)
        .to(S, { spin: 3.4, duration: 1.3, ease: "power3.in" }, 0.1);
    }
    const start = RM ? 0.3 : boom;
    tl.add(() => {
      waveAt = { x: L.hx, y: L.hy };
      show({ name: "story" }, { from: pixel(L.hx, L.hy) });
      if (!RM) gsap.timeline().fromTo(S, { wr: 0, wa: 0.62 }, { wr: 3.4, wa: 0, duration: 1.5, ease: "power2.out" }, 0);
    }, start);
    // The wordmark is thrown clear of the blast.
    if (RM) tl.to(mark, { opacity: 0, duration: 0.2 }, start);
    else {
      const middle = (markLetters.length - 1) / 2;
      markLetters.forEach((letter, i) => {
        const n = i - middle;
        const s = Math.sin(i * 2.4);
        tl.to(letter, { x: (n * 0.24 + Math.sign(n || 1) * 0.25) * W, y: (s > 0 ? 1 : -1) * H * (1 + Math.abs(s) * 0.3), rotation: n * 34 + s * 60, scale: 1.5, duration: 1.25, ease: "power1.out" }, start + 0.02);
      });
    }
    tl.add(() => void (story.held = false), start + 0.3);
  }

  // --- Start ---------------------------------------------------------------
  let resizing: ReturnType<typeof setTimeout>;
  listen("resize", () => {
    clearTimeout(resizing);
    resizing = setTimeout(() => layout(), 80);
  });
  const onVisible = () => void (last = gsap.ticker.time);
  document.addEventListener("visibilitychange", onVisible);
  cleanup.push(() => document.removeEventListener("visibilitychange", onVisible));
  void document.fonts.ready.then(() => layout());
  gsap.ticker.add(frame);

  return {
    show(next: Scene, how?: { cut?: boolean }) {
      launching?.progress(1);
      show(next, how);
    },
    tell,
    launch,
    /** Measures again after something on the page moved; the points glide there. */
    settle: (glide = true) => layout(glide),
    /** A ripple through the sphere, for typing and picking. */
    pulse(strength: number) {
      if (RM || calm || scene.name !== "home" || launching) return;
      waveAt = { x: L.hx, y: L.hy };
      gsap.fromTo(S, { noise: 0.1 }, { noise: 0.03, duration: 1.1, ease: "power2.out", overwrite: "auto" });
      gsap.fromTo(S, { wr: 0.1, wa: strength }, { wr: 1.6, wa: 0, duration: 0.9, ease: "power2.out" });
    },
    /**
     * Makes room for panels at either side of a run: words, points and
     * whatever is laid out with --room-l and --room-r glide there together.
     */
    room(left: number, right: number) {
      const root = document.documentElement;
      const move = { duration: D(0.6), ease: "power3.inOut", overwrite: true, onUpdate: () => layout() };
      gsap.to(root, { "--room-l": `${left}px`, "--room-r": `${right}px`, ...move });
    },
    /** Fills the approval ring; `full` runs once it is closed. */
    press(step: (share: number) => void, full: () => void) {
      gsap.to(S, { hold: 1, duration: 0.95 * (1 - S.hold), ease: "none", overwrite: "auto", onUpdate: () => step(S.hold), onComplete: full });
    },
    release(step: (share: number) => void) {
      gsap.to(S, { hold: 0, duration: 0.4, ease: "power2.out", overwrite: "auto", onUpdate: () => step(S.hold) });
    },
    /** Which agent the agents page shows; fractions are between two. */
    agents,
    /** Lights one planet up. */
    point(index: number | null) {
      if (scene.name !== "page") return;
      heat.forEach((one, i) => gsap.to(one, { heat: i === index ? 1 : 0, duration: D(0.6), ease: "back.out(1.6)", overwrite: true }));
    },
    grab: (grabbed: boolean) => void (story.grabbed = grabbed),
    seek(head: number) {
      story.head = clamp(head, 0, edge());
      story.following = story.head >= edge() - 0.05;
    },
    play(from?: number) {
      if (from !== undefined) story.head = from;
      story.following = false;
      story.playing = true;
    },
    pause() {
      story.playing = false;
      story.following = false;
    },
    toLive() {
      story.following = true;
      story.playing = true;
    },
    label(names: HTMLElement[], path: SVGPathElement | null) {
      tags = { names, path };
    },
    watch(watcher: (clock: Clock) => void) {
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },
    destroy() {
      gsap.ticker.remove(frame);
      launching?.kill();
      intro?.kill();
      mixing?.kill();
      story.tl?.kill();
      clearTimeout(resizing);
      cleanup.forEach((undo) => undo());
      gl?.dispose();
      gsap.killTweensOf([S, L, M, ...heat]);
      document.documentElement.classList.remove("wiping");
      fields.replaceChildren();
      fly.replaceChildren();
      beatWords.forEach((el) => el.remove());
    },
  };
}
