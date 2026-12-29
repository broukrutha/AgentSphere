// A run told as a list of beats: plan, one per step, a question when a step
// needs you, the merge and the ending. The stage plays them in order and the
// timeline scrubs through them. Everything here is a pure function of what the
// socket reported, so a live run and a reopened one tell the same story.
import { agentLabel, agentWord, baseAgentId } from "@/lib/agents";
import type { RunPhase } from "@/lib/liveRun";
import type { AgentTimelineNode, ExecutionPlan, NodeStatus, ToolRequest } from "@/lib/types";

/** The stage has this many places for agents around the core. */
export const TEAM_MAX = 9;

export type BeatKind = "plan" | "step" | "ask" | "merge" | "end";
export type Decision = "approve" | "deny";

export interface Beat {
  /** Stays the same while the run goes on, so the stage knows what is new. */
  key: string;
  kind: BeatKind;
  /** Agents this beat is about. */
  ids: string[];
  /** Every agent the plan picked, in order; empty until there is a plan. */
  team: string[];
  /** What the giant word says. */
  word: string;
  /** How the run ended ("end" beats). */
  outcome?: "completed" | "cancelled" | "error";
  /** What you answered ("ask" beats). */
  decision?: Decision;
  tool?: ToolRequest;
  tools?: { agent: string; request: ToolRequest }[];
}

export interface Ask {
  approvalId?: string;
  step: number;
  ids: string[];
  /** The step was already working when it asked (a tool, not the step itself). */
  during: boolean;
  tool?: ToolRequest;
  tools?: { agent: string; request: ToolRequest }[];
  decision?: Decision;
  /** The question left the screen; a new one can follow. Without a decision, the run was stopped. */
  cleared?: boolean;
  /** Which request of these agents this is. */
  asked: number;
}

export interface StoryStep {
  id: string;
  status: NodeStatus;
  node?: AgentTimelineNode;
}

const isAgent = (id: string) => !["orchestrator", "merger"].includes(baseAgentId(id));
const FINISHED: NodeStatus[] = ["completed", "error", "cancelled", "skipped"];
const WORKED: NodeStatus[] = ["running", "completed", "error", "cancelled"];

/**
 * The plan's steps with what is known about each agent. `earlier` holds nodes
 * of a run before this one: refining keeps them on the timeline.
 */
export function stepsOf(timeline: AgentTimelineNode[], plan: ExecutionPlan, earlier: ReadonlySet<string> = new Set()): StoryStep[][] {
  const nodes = timeline.filter((node) => isAgent(node.id) && !earlier.has(node.id));
  if (plan.length === 0) {
    const rows = new Map<number, StoryStep[]>();
    nodes.forEach((node, index) => {
      const depth = node.depth ?? index + 1;
      rows.set(depth, [...(rows.get(depth) ?? []), { id: node.id, status: node.status, node }]);
    });
    return Array.from(rows.entries())
      .sort(([a], [b]) => a - b)
      .map(([, row]) => row);
  }
  // An agent planned twice shows up as "coder", then "coder__1".
  const calls = new Map<string, number>();
  return plan
    .map((stage) =>
      (Array.isArray(stage) ? stage : [stage]).filter(isAgent).map((agent): StoryStep => {
        const call = calls.get(agent) ?? 0;
        calls.set(agent, call + 1);
        const node = nodes.filter((item) => baseAgentId(item.id) === agent)[call];
        return { id: node?.id ?? (call ? `${agent}__${call}` : agent), status: node?.status ?? "idle", node };
      })
    )
    .filter((step) => step.length > 0);
}

const waitingIn = (step: StoryStep[]) =>
  step.filter(({ status, node }) => status === "pending" && node?.owner && node.gated !== false);

/** Remembers each question a run asked; the socket only reports the open one. */
export function trackAsks(asks: Ask[], steps: StoryStep[][], before: StoryStep[][], approvalId?: string): Ask[] {
  const last = asks[asks.length - 1];
  const index = steps.findIndex((row) => waitingIn(row).length > 0);
  const waiting = index < 0 ? [] : waitingIn(steps[index]);
  const asked = waiting.reduce((sum, { node }) => sum + (node?.asked ?? 0), 0);

  // A reconnect can replace a pending request with a different one from
  // the same agent. Its local counter starts at one again, so use the ID.
  const question = (during: boolean): Ask => ({
    step: index,
    approvalId,
    asked,
    ids: waiting.map(({ id }) => id),
    during,
    tool: waiting.find(({ node }) => node?.tool)?.node?.tool,
    tools: waiting.flatMap(({ id, node }) => node?.tool ? [{ agent: id, request: node.tool }] : []),
  });
  let known = asks;
  if (last && !last.cleared) {
    // Answered, and asking again: about the next tool, without working in between.
    const replaced = approvalId && last.approvalId && last.approvalId !== approvalId;
    const again = replaced || (last.decision !== undefined && asked > last.asked);
    if (waiting.length > 0 && !again) {
      // Parallel approvals arrive one message at a time, before RUN_STATUS
      // marks the batch paused. Keep the entire batch in a single question.
      if (last.decision || (waiting.length <= last.ids.length && !approvalId)) return asks;
      return [...asks.slice(0, -1), question(last.during)];
    }
    const became = (status: NodeStatus) => steps[last.step]?.some((one) => last.ids.includes(one.id) && one.status === status);
    const decision = last.decision ?? (became("skipped") ? "deny" : became("cancelled") ? undefined : "approve");
    known = [...asks.slice(0, -1), { ...last, decision, cleared: true }];
  }
  if (waiting.length === 0) return known;
  return [...known, question(Boolean(before[index]?.some(({ status }) => WORKED.includes(status))))];
}

export function answerAsk(asks: Ask[], decision: Decision): Ask[] {
  const last = asks[asks.length - 1];
  if (!last || last.decision) return asks;
  return [...asks.slice(0, -1), { ...last, decision }];
}

/** "Research", "Research + Strategy", "3 at once". */
export function stepWord(ids: string[]): string {
  const words = Array.from(new Set(ids.map(agentWord)));
  return words.length > 2 ? `${ids.length} at once` : words.join(" + ");
}

/** "Coder", "Coder and Strategist", "Coder, Strategist and Data Analyst". */
export function namesOf(ids: string[]): string {
  const names = ids.map(agentLabel);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

interface StoryInput {
  steps: StoryStep[][];
  asks: Ask[];
  /** The merger of this run, once it has started. */
  merging: boolean;
  phase: RunPhase;
}

export function buildStory({ steps, asks, merging, phase }: StoryInput): Beat[] {
  const team = steps.flat().map(({ id }) => id).slice(0, TEAM_MAX);
  const beats: Beat[] = [{ key: "plan", kind: "plan", ids: ["orchestrator"], team: [], word: agentWord("orchestrator") }];

  for (const [index, step] of steps.entries()) {
    if (step.every(({ status }) => status === "idle")) break;
    const working = step.some(({ status }) => WORKED.includes(status));
    const work = (part: number): Beat => ({
      key: `step-${index}-${part}`,
      kind: "step",
      ids: step.filter(({ status }) => status !== "skipped").map(({ id }) => id),
      team,
      word: stepWord(step.filter(({ status }) => status !== "skipped").map(({ id }) => id)),
    });
    const own = asks.filter((ask) => ask.step === index);
    let part = 0;
    own.forEach((ask, n) => {
      if (ask.during) beats.push(work(part++));
      beats.push({ key: `ask-${index}-${n}`, kind: "ask", ids: ask.ids, team, word: "Allow?", decision: ask.decision, tool: ask.tool, tools: ask.tools });
    });
    const last = own[own.length - 1];
    if (working && (!last || (last.cleared && last.decision))) beats.push(work(part));
  }

  if (merging) beats.push({ key: "merge", kind: "merge", ids: ["merger"], team, word: agentWord("merger") });
  if (phase === "completed") beats.push({ key: "end", kind: "end", ids: [], team, word: "Done", outcome: "completed" });
  else if (phase === "cancelled") beats.push({ key: "end", kind: "end", ids: [], team, word: "Stopped", outcome: "cancelled" });
  else if (phase === "error") beats.push({ key: "end", kind: "end", ids: [], team, word: "Failed", outcome: "error" });
  return beats;
}

/** What the plan still holds, for the dim end of the timeline. */
export function upcomingWords(beats: Beat[], steps: StoryStep[][]): string[] {
  const last = beats[beats.length - 1];
  if (!last || last.kind === "end") return [];
  const ahead = steps.filter((step) => step.every(({ status }) => status === "idle")).map((step) => stepWord(step.map(({ id }) => id)));
  if (steps.length === 0) return [];
  return last.kind === "merge" ? ["Done"] : [...ahead, "Merge", "Done"];
}

export const isFinished = (status: NodeStatus): boolean => FINISHED.includes(status);
