"use client";

import { useEffect, useMemo } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  type Edge,
  type Node,
} from "@xyflow/react";
// React Flow provides this stylesheet at runtime.
import "@xyflow/react/dist/style.css";

import AgentGraphNode, { type AgentGraphNodeData } from "./AgentGraphNode";
import RunInputBar from "./RunInputBar";
import RunProgressBar from "./RunProgressBar";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";
import { prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";

const nodeTypes = { agentNode: AgentGraphNode };

// Layout constants for the floating chain. Y is now keyed off "depth" (the
// step level in the execution queue) rather than array index, so a parallel
// batch of specialists shares a row instead of stacking vertically. X spreads
// siblings within a depth level out around a shared center so a fan-out is
// visible instead of a straight line.
// Running cards grow (activity, model, live text), so rows leave room for them.
const NODE_SPACING_Y = 215;
const NODE_SPACING_X = 280;
const START_Y = 80;
// Keep the graph clear of the run bar above it and the prompt bar below it.
const FIT_PADDING = { top: "84px", bottom: "120px", x: "48px" } as const;

// UPDATED (req #3): AgentTimelineNode doesn't (yet) carry an explicit "depth"
// — that has to come from wherever the timeline is built (useAgentSocket),
// since only it knows which nodes belong to the same parallel batch vs. a
// later sequential step. This type widens the item locally so we can read an
// optional `depth` if/when it's added upstream, without touching lib/types.ts
// here. Until then, `depth` falls back to the node's index, which reproduces
// the exact previous one-node-per-row layout.
type TimelineNodeWithDepth = AgentTimelineNode & { depth?: number };

interface CenterCanvasProps {
  agentTimeline: AgentTimelineNode[];
  executionPlan: ExecutionPlan;
  isRunning: boolean;
  connected: boolean;
  onRun: (prompt: string, rerunTarget?: string) => void;
  refineTargets?: string[];
  onAction: (action: "approve" | "deny") => void;
  live: LiveRun;
  onStop: () => void;
}

// The last line a step is writing, for its card (whole text is in the Live tab).
function tailOf(text: string): string | undefined {
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed) return undefined;
  const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).replace(/[#*_`>|]/g, "").trim();
  const shown = line || trimmed.slice(-120);
  return shown.length > 120 ? "…" + shown.slice(-120) : shown;
}

// Search progress while a researcher is still searching; afterwards the bar
// goes back to an indeterminate sweep while it writes.
function searchProgress(node: LiveNode | undefined): { done: number; total: number } | undefined {
  if (!node || !["plan", "search", "sources"].includes(node.phase ?? "")) return undefined;
  const total = Math.max(node.plannedQueries.length, node.searches.length);
  if (total === 0) return undefined;
  return { done: node.searches.filter((s) => s.status !== "running").length, total };
}

function liveFields(node: LiveNode | undefined): Partial<AgentGraphNodeData> {
  if (!node) return {};
  return {
    activity: prettyActivity(node.activity),
    model: node.model,
    fellBack: node.fellBack,
    retries: node.retries,
    startedAt: node.startedAt,
    endedAt: node.endedAt,
    liveTail: tailOf(node.text),
    sourcesCount: node.sources.length || undefined,
    latencyMs: node.latencyMs,
    searches: searchProgress(node),
  };
}

interface FlowInnerProps {
  nodes: Node<AgentGraphNodeData>[];
  edges: Edge[];
}

// FIX: `fitView` as a static boolean prop on <ReactFlow> only auto-fits the
// viewport ONCE, on that ReactFlow instance's initial mount. A run starts
// with a single "orchestrator" node, so React Flow zooms/pans tightly around
// just that one node — then, as later depths (e.g. a parallel batch of
// specialists) get appended to `nodes`, they render outside that already-
// fixed viewport. They're still in the DOM and still in state; they just
// aren't visible, which reads as agents "disappearing."
//
// Fix: split the viewport-fitting concern into its own child component that
// lives *inside* <ReactFlowProvider>, so it can call the imperative
// `useReactFlow().fitView()` API every time the node count changes — not
// just once on mount.
function FlowInner({ nodes, edges }: FlowInnerProps) {
  const { fitView } = useReactFlow();

  useEffect(() => {
    if (nodes.length === 0) return;
    // Small delay lets the newly-added node(s) actually mount/measure before
    // we ask ReactFlow to fit around them; fitView() run in the same tick as
    // a nodes update can under-measure a node that just appeared.
    const id = window.requestAnimationFrame(() => {
      fitView({ padding: FIT_PADDING, duration: 300 });
    });
    return () => window.cancelAnimationFrame(id);
    // Re-fit whenever the *set* of nodes changes (added/removed), not on
    // every render — re-fitting on every status update would fight the
    // user if they've manually panned/zoomed mid-run.
  }, [nodes.length, fitView]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      fitViewOptions={{ padding: FIT_PADDING }}
      proOptions={{ hideAttribution: true }}
      panOnScroll
      zoomOnScroll={false}
      minZoom={0.5}
      maxZoom={1.5}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(124,58,237,0.12)" />
      {/* Hidden on phones: the prompt bar covers them there, and pinch-zoom
          and drag do the same job on touch screens. */}
      <Controls showInteractive={false} className="max-sm:!hidden" />
    </ReactFlow>
  );
}

export default function CenterCanvas({
  agentTimeline,
  executionPlan,
  isRunning,
  connected,
  onRun,
  refineTargets,
  onAction,
  live,
  onStop,
}: CenterCanvasProps) {
  const nodes: Node<AgentGraphNodeData>[] = useMemo(() => {
    const timelineById = new Map(agentTimeline.map((agent) => [agent.id, agent]));
    const planStages = executionPlan.map((stage) =>
      Array.isArray(stage) ? stage : [stage]
    );
    const plannedIds = planStages.flat();
    const hasPlan = planStages.length > 0;
    const timeline = (hasPlan
      ? [
          ...(timelineById.get("orchestrator")
            ? [timelineById.get("orchestrator")!]
            : [{ id: "orchestrator", label: "Orchestrator", kind: "orchestrator" as const, status: "completed" as const }]),
          ...plannedIds.map((id) =>
            timelineById.get(id) ?? {
              id,
              label: id.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase()),
              kind: "specialist" as const,
              status: "idle" as const,
            }
          ),
          ...(timelineById.get("merger")
            ? [timelineById.get("merger")!]
            : []),
        ]
      : (agentTimeline as TimelineNodeWithDepth[])) as TimelineNodeWithDepth[];

    // Resolve each node's depth (defaulting to its index so single-agent /
    // strictly sequential runs render exactly as before).
    const depths = hasPlan
      ? timeline.map((agent) => {
          if (agent.id === "orchestrator") return 0;
          const plannedIndex = plannedIds.indexOf(agent.id);
          if (plannedIndex >= 0) {
            return planStages.findIndex((stage) => stage.includes(agent.id)) + 1;
          }
          return planStages.length + 1;
        })
      : timeline.map((agent, index) => agent.depth ?? index);

    // Count how many nodes land at each depth, so we can center that row's
    // siblings around x = 0 instead of piling them all at BASE_X.
    const countAtDepth = new Map<number, number>();
    depths.forEach((depth) => {
      countAtDepth.set(depth, (countAtDepth.get(depth) ?? 0) + 1);
    });

    const placedAtDepth = new Map<number, number>();

    // FIX: `isLast` was computed from array push-order (`index ===
    // agentTimeline.length - 1`), which only matches the single most-
    // recently-pushed node rather than every node at the final depth. Any
    // sibling in the same terminal parallel batch kept a dangling bottom
    // Handle with no edge attached. Compute the true max depth once and
    // compare each node's own depth against it instead.
    const maxDepth = depths.length > 0 ? Math.max(...depths) : 0;

    return timeline.map((agent, index) => {
      const depth = depths[index];
      const totalAtDepth = countAtDepth.get(depth) ?? 1;
      const placedSoFar = placedAtDepth.get(depth) ?? 0;
      placedAtDepth.set(depth, placedSoFar + 1);

      // Center this depth's row: e.g. 3 siblings -> x offsets of -1, 0, 1
      // (times NODE_SPACING_X). A single node at a depth sits at x = 0,
      // matching the old BASE_X-only layout exactly.
      const x = (placedSoFar - (totalAtDepth - 1) / 2) * NODE_SPACING_X;

      return {
        id: agent.id,
        type: "agentNode",
        position: {
          x,
          y: START_Y + depth * NODE_SPACING_Y,
        },
        data: {
          label: agent.label,
          kind: agent.kind,
          status: agent.status,
          isFirst: depth === 0,
          isLast: depth === maxDepth,
          codeName: agent.codeName,
          description: agent.description,
          progress: agent.progress,
          owner: agent.owner,
          gated: agent.gated,
          // The node card renders Approve/Deny while awaiting approval; this
          // callback was never passed before, so those buttons did nothing.
          onAction,
          // Repeat calls ("coder__1") stream under the agent's own name.
          ...liveFields(live.nodes[agent.id] ?? live.nodes[agent.id.split("__")[0]]),
        },
        draggable: true,
      };
    });
  }, [agentTimeline, executionPlan, onAction, live.nodes]);

  const edges: Edge[] = useMemo(() => {
    const timelineById = new Map(agentTimeline.map((agent) => [agent.id, agent]));
    const planStages = executionPlan.map((stage) =>
      Array.isArray(stage) ? stage : [stage]
    );
    if (planStages.length > 0) {
      const stages = [
        ["orchestrator"],
        ...planStages,
        ...(timelineById.has("merger") ? [["merger"]] : []),
      ];
      return stages.slice(1).flatMap((stage, index) =>
        stages[index].flatMap((source) =>
          stage.map((target) => {
            const isActive = timelineById.get(target)?.status === "running";
            return {
              id: `e-${source}-${target}`,
              source,
              target,
              type: "default",
              animated: isActive,
              style: {
                stroke: isActive ? "#8b5cf6" : "#cfd3df",
                strokeWidth: isActive ? 2 : 1.5,
                strokeDasharray: isActive ? undefined : "4 4",
              },
            };
          })
        )
      );
    }

    const timeline = agentTimeline as TimelineNodeWithDepth[];
    const depths = timeline.map((agent, index) => agent.depth ?? index);

    // 1. Group nodes by their depth (row)
    const nodesByDepth = new Map<number, TimelineNodeWithDepth[]>();
    timeline.forEach((agent, i) => {
      const d = depths[i];
      if (!nodesByDepth.has(d)) nodesByDepth.set(d, []);
      nodesByDepth.get(d)!.push(agent);
    });

    const uniqueDepths = Array.from(nodesByDepth.keys()).sort((a, b) => a - b);
    const newEdges: Edge[] = [];

    // 2. Draw edges between adjacent depth levels (Fan-out / Fan-in)
    for (let i = 1; i < uniqueDepths.length; i++) {
      const prevNodes = nodesByDepth.get(uniqueDepths[i - 1])!;
      const currNodes = nodesByDepth.get(uniqueDepths[i])!;

      prevNodes.forEach((source) => {
        currNodes.forEach((target) => {
          const isActive = target.status === "running";
          newEdges.push({
            id: `e-${source.id}-${target.id}`,
            source: source.id,
            target: target.id,
            type: "default",
            animated: isActive,
            style: {
              stroke: isActive ? "#8b5cf6" : "#cfd3df",
              strokeWidth: isActive ? 2 : 1.5,
              strokeDasharray: isActive ? undefined : "4 4",
            },
          });
        });
      });
    }

    return newEdges;
    // executionPlan drives the planned edges above: without it here the graph
    // kept stale edges when a plan arrived without a timeline change.
  }, [agentTimeline, executionPlan]);

  return (
    <div className="relative flex h-full min-w-0 flex-col overflow-hidden rounded-[18px] bg-transparent ">
      <RunProgressBar
        live={live}
        executionPlan={executionPlan}
        agentTimeline={agentTimeline}
        isRunning={isRunning}
        onStop={onStop}
      />
      <div className="relative min-h-0 flex-1">
        <ReactFlowProvider>
          <FlowInner nodes={nodes} edges={edges} />
        </ReactFlowProvider>
      </div>

      <RunInputBar
        onRun={onRun}
        onStop={onStop}
        isRunning={isRunning}
        isPaused={live.phase === "paused"}
        disabled={!connected}
        refineTargets={refineTargets}
      />
    </div>
  );
}