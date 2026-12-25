// Where each step sits on the canvas and how steps connect. Pure functions,
// so the layout can be tested without rendering React Flow.
import type { Node } from "@xyflow/react";
import type { AgentTimelineNode, ExecutionPlan, NodeStatus } from "@/lib/types";
import { agentLabel } from "@/lib/agents";

// Rows are plan steps; siblings in a parallel step share a row. Running cards
// grow (activity, model, live text), so rows leave room for them.
const ROW_HEIGHT = 210;
const COLUMN_WIDTH = 290;

export interface PlacedStep {
  agent: AgentTimelineNode;
  depth: number;
  x: number;
  y: number;
  isFirst: boolean;
  isLast: boolean;
}

export type EdgeState = "idle" | "active" | "done";

export interface StepEdge {
  id: string;
  source: string;
  target: string;
  state: EdgeState;
  depth: number;
}

const stagesOf = (plan: ExecutionPlan): string[][] =>
  plan.map((stage) => (Array.isArray(stage) ? stage : [stage]));

/** Steps grouped into rows: planned steps show before they start. */
function rowsOf(timeline: AgentTimelineNode[], plan: ExecutionPlan): AgentTimelineNode[][] {
  const byId = new Map(timeline.map((agent) => [agent.id, agent]));

  if (plan.length > 0) {
    const seen = new Map<string, number>();
    const planned = stagesOf(plan).map((stage) =>
      stage
        .filter((id) => id !== "orchestrator" && id !== "merger")
        .map((agent): AgentTimelineNode => {
          // An agent planned twice gets a card per call, with the id the
          // socket hook gives the repeat ("coder", then "coder__1").
          const calls = seen.get(agent) ?? 0;
          seen.set(agent, calls + 1);
          const id = calls === 0 ? agent : `${agent}__${calls}`;
          return byId.get(id) ?? { id, label: agentLabel(id), kind: "specialist", status: "idle" };
        })
    );
    const orchestrator: AgentTimelineNode = byId.get("orchestrator") ?? {
      id: "orchestrator",
      label: agentLabel("orchestrator"),
      kind: "orchestrator",
      status: "completed",
    };
    const merger = byId.get("merger");
    return [[orchestrator], ...planned, merger ? [merger] : []].filter((row) => row.length > 0);
  }

  // No plan yet (or an old checkpoint without one): use each step's own depth.
  const rows = new Map<number, AgentTimelineNode[]>();
  timeline.forEach((agent, index) => {
    const depth = agent.depth ?? index;
    rows.set(depth, [...(rows.get(depth) ?? []), agent]);
  });
  return Array.from(rows.entries())
    .sort(([a], [b]) => a - b)
    .map(([, row]) => row);
}

export function layoutSteps(timeline: AgentTimelineNode[], plan: ExecutionPlan): PlacedStep[] {
  const rows = rowsOf(timeline, plan);
  return rows.flatMap((row, depth) =>
    row.map((agent, index) => ({
      agent,
      depth,
      x: (index - (row.length - 1) / 2) * COLUMN_WIDTH,
      y: depth * ROW_HEIGHT,
      isFirst: depth === 0,
      isLast: depth === rows.length - 1,
    }))
  );
}

function edgeState(target: NodeStatus): EdgeState {
  if (target === "running") return "active";
  if (target === "completed") return "done";
  return "idle";
}

/** Every step connects to every step of the next row (fan-out and fan-in). */
export function connectSteps(timeline: AgentTimelineNode[], plan: ExecutionPlan): StepEdge[] {
  const rows = rowsOf(timeline, plan);
  return rows.slice(1).flatMap((row, index) =>
    rows[index].flatMap((source) =>
      row.map((target) => ({
        id: `e-${source.id}-${target.id}`,
        source: source.id,
        target: target.id,
        state: edgeState(target.status),
        depth: index,
      }))
    )
  );
}

function sameData(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

/**
 * Carries React Flow's own state over to freshly computed nodes.
 *
 * React Flow hides a node until it has been measured, and forgets the
 * measurement when it receives a new object without `measured`. Nodes are
 * recomputed for every streamed token, so without this the whole graph blinks
 * out several times a second during a run. An unchanged node keeps its
 * identity, so React Flow does not re-render it at all.
 */
export function reconcileNodes<N extends Node>(
  previous: N[],
  next: N[],
  moved: ReadonlySet<string> = new Set()
): N[] {
  const before = new Map(previous.map((node) => [node.id, node]));
  let changed = previous.length !== next.length;
  const merged = next.map((node, index) => {
    const old = before.get(node.id);
    if (!old) {
      changed = true;
      return node;
    }
    // A card the user dragged stays where they put it.
    const position = moved.has(node.id) ? old.position : node.position;
    if (
      old.position.x === position.x &&
      old.position.y === position.y &&
      sameData(old.data, node.data)
    ) {
      if (previous[index] !== old) changed = true;
      return old;
    }
    changed = true;
    return { ...old, position, data: node.data };
  });
  return changed ? merged : previous;
}
