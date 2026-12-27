// Live state of the current run, built from the backend's socket messages:
//   RUN_STATUS     running / paused / completed / cancelled / error / idle
//   NODE_STREAM    text a node is writing right now (delta), or "clear" (reset)
//   NODE_ACTIVITY  progress notes: model answering, fallback, searches, sources, tools
//   NODE_UPDATE    a node started, finished, failed or was stopped
// Kept as a pure reducer so it is easy to test and cheap to render.

const ENDED_EARLY: Record<string, string | undefined> = { cancelled: "Stopped", error: "Failed", skipped: "Skipped" };

/** "busy" is only ever an answer to something you sent, never a phase. */
export type RunPhase = "idle" | "running" | "paused" | "completed" | "cancelled" | "error";

export interface SourceRef {
  id: number;
  title: string;
  url: string;
  domain: string;
}

export interface SearchItem {
  query: string;
  status: "running" | "done" | "error";
  found?: number;
}

export interface LiveNode {
  text: string;
  activity?: string;
  phase?: string;
  model?: string;
  /** True once the node had to switch to another model or provider. */
  fellBack?: boolean;
  retries: number;
  startedAt?: number;
  endedAt?: number;
  searches: SearchItem[];
  plannedQueries: string[];
  sources: SourceRef[];
  tokens?: number;
  latencyMs?: number;
}

export interface LiveRun {
  phase: RunPhase;
  startedAt?: number;
  elapsedMs?: number;
  tokens?: number;
  message?: string;
  failedNode?: string;
  nodes: Record<string, LiveNode>;
  /** Node whose text arrived most recently: what the Live view follows. */
  focus?: string;
}

export const initialLiveRun: LiveRun = { phase: "idle", nodes: {} };

export function emptyNode(): LiveNode {
  return { text: "", retries: 0, searches: [], plannedQueries: [], sources: [] };
}

// Long answers are capped in memory; the full text arrives with the result.
const MAX_LIVE_CHARS = 200_000;

type Msg = Record<string, unknown> & { type?: string };

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asSources(value: unknown): SourceRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .map((s, i) => ({
      id: num(s.id) ?? i + 1,
      title: str(s.title) ?? str(s.domain) ?? str(s.url) ?? "Source",
      url: str(s.url) ?? "",
      domain: str(s.domain) ?? "",
    }))
    .filter((s) => /^https?:\/\//i.test(s.url));
}

function patchNode(state: LiveRun, node: string, patch: (n: LiveNode) => LiveNode): LiveRun {
  const current = state.nodes[node] ?? emptyNode();
  return { ...state, nodes: { ...state.nodes, [node]: patch(current) } };
}

function upsertSearch(list: SearchItem[], item: SearchItem): SearchItem[] {
  const index = list.findIndex((s) => s.query === item.query);
  if (index === -1) return [...list, item];
  const next = [...list];
  next[index] = { ...next[index], ...item };
  return next;
}

export function liveReducer(state: LiveRun, msg: Msg): LiveRun {
  const node = str(msg.node);
  const ts = num(msg.ts) ?? Date.now();

  switch (msg.type) {
    case "RUN_STATUS": {
      const status = str(msg.status) as RunPhase | "busy" | undefined;
      if (!status) return state;
      if (status === "running") {
        // A fresh run starts clean; a resumed one keeps what it has.
        // The orchestrator is announced just before this message, so nodes
        // already running are kept.
        const fresh = msg.resume !== true;
        const running = Object.fromEntries(
          Object.entries(state.nodes).filter(([, n]) => n.startedAt && !n.endedAt)
        );
        return {
          ...(fresh ? { ...initialLiveRun, nodes: running } : state),
          phase: "running",
          // A run that waited for you goes on counting where it left off.
          startedAt: ts - (num(msg.elapsed_ms) ?? 0),
          elapsedMs: undefined,
          message: undefined,
          failedNode: undefined,
        };
      }
      if (status === "busy") return state;
      if (status === "idle") {
        return state.phase === "running" ? { ...state, phase: "idle" } : state;
      }
      return {
        ...state,
        phase: status,
        elapsedMs: num(msg.elapsed_ms) ?? state.elapsedMs,
        tokens: num(msg.tokens) ?? state.tokens,
        message: str(msg.message),
        failedNode: status === "error" ? node : undefined,
      };
    }

    case "NODE_STREAM": {
      if (!node) return state;
      if (msg.reset) {
        return patchNode(state, node, (n) => ({ ...n, text: "" }));
      }
      const delta = typeof msg.delta === "string" ? msg.delta : "";
      if (!delta) return state;
      const next = patchNode(state, node, (n) => {
        const text = n.text + delta;
        return { ...n, text: text.length > MAX_LIVE_CHARS ? text.slice(-MAX_LIVE_CHARS) : text };
      });
      return { ...next, focus: node };
    }

    case "NODE_ACTIVITY": {
      if (!node) return state;
      const phase = str(msg.phase);
      const label = str(msg.label);
      return patchNode(state, node, (n) => {
        const out: LiveNode = { ...n, phase: phase ?? n.phase };
        if (label && phase !== "sources") out.activity = label;
        if (phase === "model" && str(msg.model)) out.model = str(msg.model);
        if (phase === "fallback") {
          out.fellBack = true;
          out.model = str(msg.model) ?? out.model;
        }
        if (phase === "retry") out.retries = n.retries + 1;
        if (phase === "plan" && Array.isArray(msg.queries)) {
          const queries = msg.queries.filter((q): q is string => typeof q === "string");
          out.plannedQueries = Array.from(new Set([...n.plannedQueries, ...queries]));
        }
        if (phase === "search" && str(msg.query)) {
          const status = str(msg.status);
          out.searches = upsertSearch(n.searches, {
            query: str(msg.query)!,
            status: status === "done" || status === "error" ? status : "running",
            found: num(msg.found),
          });
        }
        if (phase === "sources") {
          const sources = asSources(msg.sources);
          if (sources.length) out.sources = sources;
        }
        return out;
      });
    }

    case "NODE_UPDATE": {
      if (!node) return state;
      const status = str(msg.status);
      if (status === "running") {
        return patchNode(state, node, (n) => ({
          ...n,
          startedAt: n.startedAt && !n.endedAt ? n.startedAt : ts,
          endedAt: undefined,
        }));
      }
      if (status === "completed" || status === "error" || status === "cancelled" || status === "skipped") {
        return patchNode(state, node, (n) => {
          const sources = asSources(msg.sources);
          return {
            ...n,
            text: "",
            endedAt: ts,
            model: str(msg.model) ?? n.model,
            sources: sources.length ? sources : n.sources,
            tokens: num(msg.tokens) ?? n.tokens,
            latencyMs: num(msg.latency_ms) ?? n.latencyMs,
            activity: ENDED_EARLY[status] ?? n.activity,
            searches: n.searches.map((s) => (s.status === "running" ? { ...s, status: "error" } : s)),
          };
        });
      }
      return state;
    }

    case "REHYDRATE_STATE": {
      // What the checkpoint knows about finished nodes; a run in flight is
      // replayed right after this message.
      const timeline = Array.isArray(msg.timeline) ? msg.timeline : [];
      const nodes: Record<string, LiveNode> = {};
      for (const entry of timeline) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const id = str(e.id);
        if (!id) continue;
        nodes[id] = {
          ...emptyNode(),
          model: str(e.model),
          sources: asSources(e.sources),
          latencyMs: num(e.latency_ms),
        };
      }
      return { ...initialLiveRun, nodes };
    }

    default:
      return state;
  }
}

/** "1:05", "12.4s", "850ms" — compact durations for timers and badges. */
export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

/** Provider of a "provider:id" model string, for badges. */
export function providerOf(model: string | undefined): "groq" | "gemini" | undefined {
  const head = (model ?? "").split(":", 1)[0].toLowerCase();
  return head === "groq" || head === "gemini" ? head : undefined;
}

/** Short display name: "gemini:gemini-flash-latest" -> "gemini-flash-latest". */
export function shortModel(model: string | undefined): string {
  if (!model) return "";
  const id = model.includes(":") ? model.slice(model.indexOf(":") + 1) : model;
  return id.split("/").pop() ?? id;
}

/** The numbered list that research ends with: `1. [Title](https://…) (site)`. */
export function sourcesIn(markdown: string): SourceRef[] {
  const heading = [...markdown.matchAll(/^#{1,3}[ \t]*Sources[ \t]*$/gim)].pop();
  if (!heading) return [];
  const list = markdown.slice(heading.index + heading[0].length).split(/^#{1,3}[ \t]/m)[0];
  return [...list.matchAll(/^(\d{1,3})\.[ \t]+\[(.*)\]\((https?:\/\/\S+)\)/gm)].map(([, id, title, url]) => ({
    id: Number(id),
    title,
    url,
    domain: url.split("/")[2],
  }));
}

/**
 * Make [n] citation markers clickable by pointing them at their source. A
 * finished text brings its own list of sources, which is the right one for its
 * numbers and is still there after a reload; until then `found` stands in.
 * Markers inside code (fenced or inline) are left alone, as are numbers
 * with no matching source and existing markdown links like [1](url).
 */
export function linkCitations(markdown: string, found: SourceRef[]): string {
  const own = sourcesIn(markdown);
  const sources = own.length > 0 ? own : found;
  if (sources.length === 0) return markdown;
  const byId = new Map(sources.map((s) => [s.id, s]));
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => {
      if (i % 2 === 1) return part; // code
      return part.replace(/\[(\d{1,3})\](?!\()/g, (whole, n: string) => {
        const source = byId.get(Number(n));
        if (!source) return whole;
        const title = source.title.replace(/"/g, "'");
        return `[[${n}]](${source.url} "${title}")`;
      });
    })
    .join("");
}

/** Steps finished / total for the run progress bar. */
export function runProgress(
  plan: Array<string | string[]>,
  statuses: Record<string, string>
): { done: number; total: number } {
  const agents = plan.flatMap((step) => (Array.isArray(step) ? step : [step]));
  const total = agents.length + 2; // orchestrator and merger bracket the plan
  const finished = (id: string) => ["completed", "error", "cancelled", "skipped"].includes(statuses[id] ?? "");
  const done =
    (finished("orchestrator") || agents.length > 0 ? 1 : 0) +
    agents.filter(finished).length +
    (finished("merger") ? 1 : 0);
  return { done: Math.min(done, total), total };
}

/**
 * The step the run bar talks about: the one whose words arrived last if it
 * is still running, else the first running step. `others` counts the rest
 * running beside it (a parallel step).
 */
export function activeStep(
  live: LiveRun,
  runningIds: string[]
): { id?: string; activity?: string; others: number } {
  if (runningIds.length === 0) return { others: 0 };
  const base = (id: string) => id.split("__")[0];
  const focus = live.focus;
  const id = runningIds.find((r) => focus && base(r) === base(focus)) ?? runningIds[0];
  const node = live.nodes[id] ?? live.nodes[base(id)];
  return { id, activity: node?.activity, others: runningIds.length - 1 };
}

/** "Answering with gemini:gemini-flash-latest" -> "Answering with gemini-flash-latest". */
export function prettyActivity(text: string | undefined): string | undefined {
  if (!text) return text;
  return text.replace(/\b(?:groq|gemini):(\S+)/gi, (_, id: string) => id.split("/").pop() ?? id);
}

/** What an agent is doing, in a word or a line. */
export function activityOf(node: LiveNode | undefined): string {
  if (!node) return "Starting";
  // Which model answers is in the badge beside it, the searches are listed below.
  if (node.text) return "Writing";
  if (node.searches.some(({ status }) => status === "running")) return "Searching the web";
  if (node.phase === "model") return "Thinking";
  return prettyActivity(node.activity) ?? "Thinking";
}
