// Everything the workspace page shows about a run, as one pure function of
// what happened: messages from the socket, plus what you did here. A tab that
// opens a run half way folds the events it missed over the saved state, so it
// ends up with exactly what a tab that was there from the start has.
import { agentLabel, baseAgentId } from "@/lib/agents";
import { initialLiveRun, liveReducer, type LiveRun, type RunPhase } from "@/lib/liveRun";
import { applyReport, currentCall, getAgentKind } from "@/lib/timeline";
import type { AgentTimelineNode, ExecutionPlan, NodeStatus, SpecialistResult, ToolRequest } from "@/lib/types";

export interface Session {
  approvalId?: string;
  prompt: string;
  timeline: AgentTimelineNode[];
  /** Steps of the run before this one: refining one agent keeps them. */
  earlier: ReadonlySet<string>;
  plan: ExecutionPlan;
  /** What the plan asks of each agent. */
  tasks: Record<string, string>;
  results: SpecialistResult[];
  artifact: string;
  drafts: string[];
  isFinalReady: boolean;
  tokens: number | null;
  latencyMs: number | null;
  isRunning: boolean;
  live: LiveRun;
  /** A prompt went out from here and the server has not started on it yet. */
  sent: boolean;
}

const NONE: ReadonlySet<string> = new Set();

export const emptySession: Session = {
  prompt: "",
  timeline: [],
  earlier: NONE,
  plan: [],
  tasks: {},
  results: [],
  artifact: "",
  drafts: [],
  isFinalReady: false,
  tokens: null,
  latencyMs: null,
  isRunning: false,
  live: initialLiveRun,
  sent: false,
};

export type Message = Record<string, unknown> & { type?: string };

export type SessionAction =
  | Message
  | { type: "CLEAR" }
  | { type: "DISCONNECTED" }
  | { type: "SEND"; prompt: string; mode: "creator" | "modifier" };

const PHASES: RunPhase[] = ["idle", "running", "paused", "completed", "cancelled", "error"];
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number | null => (typeof value === "number" ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const planned = (prompt: string): AgentTimelineNode => ({
  id: "orchestrator",
  label: agentLabel("orchestrator"),
  kind: "orchestrator",
  status: prompt ? "running" : "idle",
  depth: 0,
});

/** "Coder", and "Coder (2)" for the second time it works in one run. */
function result(id: string, output: string): SpecialistResult {
  const call = Number(id.split("__")[1] ?? 0);
  return { id, label: call ? `${agentLabel(id)} (${call + 1})` : agentLabel(id), output };
}

/** The outputs in a checkpoint, named the way the timeline names their steps. */
function savedResults(names: unknown[], outputs: unknown[], skipped: ReadonlySet<string>): SpecialistResult[] {
  const calls = new Map<string, number>();
  return names.map(text).flatMap((name, i) => {
    const call = calls.get(name) ?? 0;
    calls.set(name, call + 1);
    const id = call ? `${name}__${call}` : name;
    const output = text(outputs[i]);
    return name && output && !skipped.has(id) ? [result(id, output)] : [];
  });
}

/** REHYDRATE_STATE, and GET /workspace/{id}/state (backend core/run_state.py). */
function rehydrate(state: Session, message: Message): Session {
  const values = record(message.values);
  const timeline = list(message.timeline)
    .map(record)
    .filter((node) => text(node.id))
    .map((node): AgentTimelineNode => ({
      id: text(node.id),
      label: agentLabel(text(node.id)),
      kind: getAgentKind(baseAgentId(text(node.id))),
      status: (text(node.status) || "completed") as NodeStatus,
      depth: count(node.depth) ?? undefined,
      owner: text(node.owner) || undefined,
      gated: typeof node.gated === "boolean" ? node.gated : undefined,
      tool: (node.tool as ToolRequest | null) ?? undefined,
      asked: node.gated ? 1 : 0,
    }));
  const phase = PHASES.find((name) => name === message.status) ?? "idle";
  const skipped = new Set(timeline.filter(({ status }) => status === "skipped").map(({ id }) => id));
  const saved: Session = {
    ...emptySession,
    prompt: text(message.prompt),
    approvalId: text(message.approval_id) || undefined,
    drafts: state.drafts,
    timeline,
    plan: list(values.execution_plan) as ExecutionPlan,
    tasks: record(values.agent_tasks) as Record<string, string>,
    results: savedResults(list(values.specialist_name), list(values.specialist_output), skipped),
    artifact: text(values.final_artifact),
    isFinalReady: Boolean(values.final_artifact),
    tokens: count(values.tokens),
    latencyMs: count(values.latency_ms),
    isRunning: phase === "running" || phase === "paused",
    live: {
      ...liveReducer(initialLiveRun, message),
      phase,
      message: text(message.message) || undefined,
      failedNode: text(message.failed_node) || undefined,
    },
  };
  if (!Array.isArray(message.events)) return saved;
  const now = message.events.map(record).reduce<Session>(sessionReducer, saved);
  // Counted from this computer's clock: the server's may differ.
  const startedAt = Date.now() - (count(message.elapsed_ms) ?? 0);
  return { ...now, isRunning: saved.isRunning, live: { ...now.live, phase, startedAt } };
}

export function sessionReducer(state: Session, action: SessionAction): Session {
  const message = action as Message;
  switch (action.type) {
    case "CLEAR":
      return emptySession;

    case "DISCONNECTED":
      return state.isRunning ? { ...state, isRunning: false, sent: false } : state;

    case "SEND": {
      const { prompt, mode } = message as { prompt: string; mode: string };
      const live: LiveRun = { ...initialLiveRun, phase: "running", startedAt: Date.now() };
      if (mode !== "modifier") {
        return { ...emptySession, prompt, drafts: state.drafts, timeline: [planned(prompt)], isRunning: true, live, sent: true };
      }
      // Refining one agent: the finished steps and outputs stay where they are.
      const kept = state.timeline.filter(({ id }) => id !== "orchestrator");
      return {
        ...state,
        prompt,
        earlier: new Set(kept.map(({ id }) => id)),
        timeline: [planned(prompt), ...kept],
        plan: [],
        tasks: {},
        drafts: state.artifact.trim() ? [...state.drafts, state.artifact] : state.drafts,
        isFinalReady: false,
        isRunning: true,
        live,
        sent: true,
      };
    }

    case "REHYDRATE_STATE":
      return rehydrate(state, message);

    case "RUN_STATUS": {
      const status = text(message.status);
      const node = text(message.node);
      const live = liveReducer(state.live, node ? { ...message, node: currentCall(state.timeline, node) } : message);
      const isRunning = status === "running" || status === "paused" ? true : status === "busy" ? state.isRunning : false;
      const approvalId = status === "paused" ? text(message.approval_id) || undefined : undefined;
      return { ...state, live, isRunning, approvalId };
    }

    case "NODE_STREAM":
    case "NODE_ACTIVITY":
      // Agents are named, not their calls: what an agent says is about the
      // last time it was started.
      return { ...state, live: liveReducer(state.live, { ...message, node: currentCall(state.timeline, text(message.node)) }) };

    case "NODE_UPDATE":
      return update(state, message);

    default:
      return state;
  }
}

function update(before: Session, message: Message): Session {
  const node = text(message.node);
  const status = text(message.status) as NodeStatus;
  if (!node || !status) return before;

  let state = before;
  if (node === "orchestrator" && status === "running") {
    // A new run. Sent from here it is on screen already; sent from another
    // tab, it replaces what this one shows.
    state = before.sent
      ? { ...before, sent: false }
      : { ...emptySession, prompt: text(message.prompt) || before.prompt, drafts: before.drafts, isRunning: true, live: { ...initialLiveRun, phase: "running" } };
  }

  const timeline = applyReport(state.timeline, {
    node,
    status,
    owner: text(message.owner) || undefined,
    depth: count(message.depth) ?? undefined,
    gated: typeof message.gated === "boolean" ? message.gated : undefined,
    tool: message.tool as ToolRequest | null,
  });
  const id = currentCall(timeline, node);
  const next: Session = { ...state, timeline, live: liveReducer(state.live, { ...message, node: id }) };

  if (Array.isArray(message.execution_plan)) {
    next.plan = message.execution_plan as ExecutionPlan;
    next.tasks = record(message.agent_tasks) as Record<string, string>;
  }
  if (status !== "completed") return next;
  const artifact = text(message.artifact);
  if (node === "merger") {
    return {
      ...next,
      artifact: artifact || state.artifact,
      isFinalReady: true,
      tokens: count(message.tokens) ?? state.tokens,
      latencyMs: count(message.latency_ms) ?? state.latencyMs,
    };
  }
  if (getAgentKind(node) === "specialist" && artifact) {
    next.results = [...state.results.filter((one) => one.id !== id), result(id, artifact)];
  }
  return next;
}

/** Agents whose step waits for your answer. */
export const waitingFor = (timeline: AgentTimelineNode[]): string[] =>
  timeline.filter(({ status, gated }) => status === "pending" && gated === true).map(({ id }) => id);
