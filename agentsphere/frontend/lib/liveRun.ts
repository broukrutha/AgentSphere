// Live state of the current run, built from the backend's socket messages:
//   RUN_STATUS     running / paused / completed / cancelled / error / idle
//   NODE_STREAM    text a node is writing right now (delta), or "clear" (reset)
//   NODE_ACTIVITY  progress notes: model answering, fallback, searches, sources, tools
//   NODE_UPDATE    a node started, finished, failed or was stopped
// Kept as a pure reducer so it is easy to test and cheap to render.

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

const VALID_RUN_PHASES = new Set<RunPhase>([
  "idle",
  "running",
  "paused",
  "completed",
  "cancelled",
  "error",
]);

function isSafeHttpUrl(raw: string): boolean {
  if (!raw || /[\s\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function asSources(value: unknown): SourceRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && !Array.isArray(s))
    .map((s, i) => ({
      id: num(s.id) ?? i + 1,
      title: str(s.title) ?? str(s.domain) ?? str(s.url) ?? "Source",
      url: str(s.url) ?? "",
      domain: str(s.domain) ?? "",
    }))
    .filter((s) => isSafeHttpUrl(s.url));
}

function patchNode(state: LiveRun, node: string, patch: (n: LiveNode) => LiveNode): LiveRun {
  const current = state.nodes[node] ?? emptyNode();
  return { ...state, nodes: { ...state.nodes, [node]: patch(current) } };
}

function upsertSearch(list: SearchItem[], item: SearchItem): SearchItem[] {
  const index = list.findIndex((s) => s.query === item.query);
  if (index === -1) return [...list, item];
  const next = [...list];
  next[index] = {
    ...next[index],
    ...item,
    found: item.found ?? next[index].found,
  };
  return next;
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  // Avoid leaving an orphaned UTF-16 low surrogate at index 0.
  const firstCode = sliced.charCodeAt(0);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    return sliced.slice(1);
  }
  return sliced;
}

export function liveReducer(state: LiveRun, msg: Msg): LiveRun {
  const node = str(msg.node);
  const ts = num(msg.ts) ?? Date.now();

  switch (msg.type) {
    case "RESET":
      return initialLiveRun;

    case "RUN_STATUS": {
      const rawStatus = str(msg.status);
      if (!rawStatus || !VALID_RUN_PHASES.has(rawStatus as RunPhase)) return state;
      const status = rawStatus as RunPhase;
      if (status === "running") {
        // A fresh run starts clean; a resumed one keeps what it has.
        // Drop stale open nodes from a prior failed/disconnected run, keeping
        // only orchestrator or nodes started in the current run.
        const fresh = msg.resume !== true && !msg.replay;
        const msgStartedAt = num(msg.started_at);
        const running = Object.fromEntries(
          Object.entries(state.nodes).filter(
            ([id, n]) =>
              n.startedAt &&
              !n.endedAt &&
              (id === "orchestrator" ||
                (msgStartedAt !== undefined && n.startedAt >= msgStartedAt))
          )
        );
        return {
          ...(fresh ? { ...initialLiveRun, nodes: running } : state),
          phase: "running",
          startedAt: msgStartedAt ?? (fresh ? ts : state.startedAt ?? ts),
          elapsedMs: undefined,
          message: undefined,
          failedNode: undefined,
        };
      }
      if (status === "idle") {
        return state.phase === "running" ? { ...state, phase: "idle" } : state;
      }
      if (status === "completed" || status === "cancelled" || status === "error") {
        const closedNodes: Record<string, LiveNode> = {};
        for (const [id, n] of Object.entries(state.nodes)) {
          const isOpen = !n.endedAt;
          const searches = n.searches.map((s) =>
            s.status === "running" ? { ...s, status: "error" as const } : s
          );
          closedNodes[id] = {
            ...n,
            endedAt: n.endedAt ?? ts,
            searches,
            activity:
              isOpen && status === "cancelled"
                ? n.activity ?? "Stopped"
                : isOpen && status === "error"
                ? n.activity ?? "Failed"
                : n.activity,
          };
        }
        return {
          ...state,
          phase: status,
          nodes: closedNodes,
          elapsedMs: num(msg.elapsed_ms) ?? state.elapsedMs,
          tokens: num(msg.tokens) ?? state.tokens,
          message: str(msg.message),
          failedNode: status === "error" ? node : undefined,
        };
      }
      return {
        ...state,
        phase: status,
        elapsedMs: num(msg.elapsed_ms) ?? state.elapsedMs,
        tokens: num(msg.tokens) ?? state.tokens,
        message: str(msg.message),
        failedNode: undefined,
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
        return { ...n, text: sliceTailSafe(text, MAX_LIVE_CHARS) };
      });
      return { ...next, focus: node };
    }

    case "NODE_ACTIVITY": {
      if (!node) return state;
      const phase = str(msg.phase);
      const label = str(msg.label);
      return patchNode(state, node, (n) => {
        const preserveSearchPhase =
          n.phase === "search" &&
          (phase === "retry" || phase === "fallback" || phase === "notice");
        const out: LiveNode = {
          ...n,
          phase: preserveSearchPhase ? n.phase : phase ?? n.phase,
        };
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
        return patchNode(state, node, (n) => {
          // Restarting a previously finished node resets all transient run data.
          if (n.endedAt !== undefined) {
            return { ...emptyNode(), startedAt: ts };
          }
          return {
            ...n,
            startedAt: n.startedAt ?? ts,
          };
        });
      }
      if (status === "completed" || status === "error" || status === "cancelled") {
        return patchNode(state, node, (n) => {
          const sources = asSources(msg.sources);
          return {
            ...n,
            // Preserve partial streamed text on error/cancelled when no artifact exists.
            text: status === "completed" ? "" : n.text,
            endedAt: ts,
            model: str(msg.model) ?? n.model,
            sources: sources.length ? sources : n.sources,
            tokens: num(msg.tokens) ?? n.tokens,
            latencyMs: num(msg.latency_ms) ?? n.latencyMs,
            activity: status === "cancelled" ? "Stopped" : status === "error" ? "Failed" : n.activity,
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
      const pending = Array.isArray(msg.pending_approval_nodes) ? msg.pending_approval_nodes : [];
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
      return {
        ...initialLiveRun,
        phase: pending.length > 0 ? "paused" : "idle",
        nodes,
      };
    }

    default:
      return state;
  }
}

/** "1:05", "12.4s", "850ms" — compact durations for timers and badges. */
export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const seconds = ms / 1000;
  const roundedTenths = Math.round(seconds * 10) / 10;
  if (roundedTenths < 10) return `${roundedTenths.toFixed(1)}s`;
  const wholeSeconds = Math.round(seconds);
  if (wholeSeconds < 60) return `${wholeSeconds}s`;
  const minutes = Math.floor(wholeSeconds / 60);
  return `${minutes}:${String(wholeSeconds % 60).padStart(2, "0")}`;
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

function encodeCitationDestination(url: string): string | null {
  if (!isSafeHttpUrl(url)) return null;
  const encoded = url
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
  return `<${encoded}>`;
}

function escapeCitationTitle(title: string): string {
  return title
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, " ")
    .replace(/\r/g, " ");
}

function linkCitationsInProse(
  text: string,
  byId: Map<number, { dest: string; title: string }>
): string {
  return text.replace(/\[(\d{1,3})\](?!\()/g, (whole, n: string) => {
    const entry = byId.get(Number(n));
    if (!entry) return whole;
    return `[[${n}]](${entry.dest} "${entry.title}")`;
  });
}

function linkCitationsInLine(
  line: string,
  byId: Map<number, { dest: string; title: string }>
): string {
  let out = "";
  let i = 0;
  let proseStart = 0;

  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }

    let openEnd = i;
    while (openEnd < line.length && line[openEnd] === "`") openEnd++;
    const tickLen = openEnd - i;

    // Look for a closing run of EXACTLY `tickLen` backticks.
    let closeStart = -1;
    let j = openEnd;
    while (j < line.length) {
      if (line[j] !== "`") {
        j++;
        continue;
      }
      let runEnd = j;
      while (runEnd < line.length && line[runEnd] === "`") runEnd++;
      if (runEnd - j === tickLen) {
        closeStart = j;
        break;
      }
      j = runEnd;
    }

    if (closeStart !== -1) {
      out += linkCitationsInProse(line.slice(proseStart, i), byId);
      out += line.slice(i, closeStart + tickLen);
      i = closeStart + tickLen;
      proseStart = i;
    } else {
      i = openEnd;
    }
  }

  out += linkCitationsInProse(line.slice(proseStart), byId);
  return out;
}

/**
 * Make [n] citation markers clickable by pointing them at their source.
 * Markers inside code (fenced, including unclosed streaming fences, or inline
 * backtick spans of any length) are left alone, as are numbers with no
 * matching source and existing markdown links like [1](url).
 */
export function linkCitations(markdown: string, sources: SourceRef[]): string {
  if (!markdown || sources.length === 0) return markdown;
  const byId = new Map<number, { dest: string; title: string }>();
  for (const source of sources) {
    const dest = encodeCitationDestination(source.url);
    if (!dest) continue;
    byId.set(source.id, { dest, title: escapeCitationTitle(source.title) });
  }
  if (byId.size === 0) return markdown;

  const lines = markdown.split(/(\r?\n)/);
  let openFence: { char: "`" | "~"; len: number } | null = null;

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (openFence) {
      const closeMatch = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.len
      ) {
        openFence = null;
      }
      continue;
    }

    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
    if (openMatch) {
      const char = openMatch[1][0] as "`" | "~";
      const info = openMatch[2];
      if (!(char === "`" && info.includes("`"))) {
        openFence = { char, len: openMatch[1].length };
        continue;
      }
    }

    lines[i] = linkCitationsInLine(line, byId);
  }

  return lines.join("");
}

/** Steps finished / total for the run progress bar. */
export function runProgress(
  plan: Array<string | string[]>,
  statuses: Record<string, string>
): { done: number; total: number } {
  const agents = plan.flatMap((step) => (Array.isArray(step) ? step : [step]));
  const total = agents.length + 2; // orchestrator and merger bracket the plan
  const finished = (id: string) => ["completed", "error", "cancelled"].includes(statuses[id] ?? "");
  const orchStatus = statuses["orchestrator"];
  // While orchestrator is re-planning (e.g. modifier mode), prior step
  // completions belong to the previous draft and should not inflate progress.
  if (orchStatus === "pending" || orchStatus === "running") {
    return { done: 0, total };
  }

  const seen = new Map<string, number>();
  let agentsDone = 0;
  for (const agent of agents) {
    const count = seen.get(agent) ?? 0;
    seen.set(agent, count + 1);
    const key = count === 0 ? agent : `${agent}__${count}`;
    if (finished(key)) agentsDone += 1;
  }

  const orchDone = finished("orchestrator") || (!orchStatus && agents.length > 0);
  const done = (orchDone ? 1 : 0) + agentsDone + (finished("merger") ? 1 : 0);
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
