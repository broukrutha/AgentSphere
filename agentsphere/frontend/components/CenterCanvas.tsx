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

import AgentGraphNode, { type AgentGraphNodeData, type PendingToolInfo } from "./AgentGraphNode";
import RunInputBar from "./RunInputBar";
import RunProgressBar from "./RunProgressBar";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";
import { prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";

const nodeTypes = { agentNode: AgentGraphNode };

// Layout constants for the floating chain. Y is keyed off "depth" (the
// step level in the execution queue) so parallel batches share a row.
// Running cards grow (activity, model, live text), so rows leave room for them.
const NODE_SPACING_Y = 215;
const NODE_SPACING_X = 280;
const START_Y = 80;
const DESKTOP_FIT_PADDING = { top: "84px", bottom: "120px", x: "48px" } as const;
const MOBILE_FIT_PADDING = { top: "84px", bottom: "176px", x: "20px" } as const;

type TimelineNodeWithExtras = AgentTimelineNode & {
  depth?: number;
  tool?: PendingToolInfo;
};

interface CenterCanvasProps {
  agentTimeline: AgentTimelineNode[];
  executionPlan: ExecutionPlan;
  isRunning: boolean;
  connected: boolean;
  onRun: (prompt: string, rerunTarget?: string) => void | boolean;
  refineTargets?: string[];
  onAction: (action: "approve" | "deny") => void | boolean;
  live: LiveRun;
  onStop: () => void | boolean;
  workspaceId?: string;
  pendingApprovalNodes?: string[];
  pendingToolApprovals?: Record<string, PendingToolInfo>;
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

function formatAgentLabel(id: string): string {
  const [base, repeat] = id.split("__");
  const title = base.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
  return repeat ? `${title} (${Number(repeat) + 1})` : title;
}

interface FlowInnerProps {
  nodes: Node<AgentGraphNodeData>[];
  edges: Edge[];
  layoutSignature: string;
}

// Split viewport-fitting inside <ReactFlowProvider> so fitView re-runs whenever
// node IDs or positions change (not only on mount or node count).
function FlowInner({ nodes, edges, layoutSignature }: FlowInnerProps) {
  const { fitView } = useReactFlow();

  useEffect(() => {
    if (nodes.length === 0) return;
    const runFit = () => {
      const padding =
        typeof window !== "undefined" && window.innerWidth < 640
          ? MOBILE_FIT_PADDING
          : DESKTOP_FIT_PADDING;
      fitView({ padding, duration: 250, minZoom: 0.3, maxZoom: 1.0 });
    };
    const rafId = window.requestAnimationFrame(runFit);
    const timerId = window.setTimeout(runFit, 180);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
    };
  }, [layoutSignature, nodes.length, fitView]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesDraggable={false}
      fitViewOptions={{ padding: DESKTOP_FIT_PADDING, minZoom: 0.3, maxZoom: 1.0 }}
      proOptions={{ hideAttribution: true }}
      panOnScroll
      zoomOnScroll={false}
      minZoom={0.3}
      maxZoom={1.5}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(124,58,237,0.12)" />
      {/* Offset above the floating prompt bar on desktop; hidden on phones where
          pinch-zoom and drag handle navigation. */}
      <Controls showInteractive={false} className="max-sm:!hidden !bottom-[104px] !left-3" />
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
  workspaceId,
  pendingApprovalNodes = [],
  pendingToolApprovals,
}: CenterCanvasProps) {
  const { nodes, edges } = useMemo(() => {
    const timelineList = agentTimeline as TimelineNodeWithExtras[];
    const timelineById = new Map(timelineList.map((agent) => [agent.id, agent]));

    // Normalize non-empty stages and assign unique instance IDs per stage occurrence
    // if the execution plan repeats the same specialist id.
    const planStagesRaw = executionPlan
      .map((stage) => (Array.isArray(stage) ? stage : [stage]).filter(Boolean))
      .filter((stage) => stage.length > 0);
    const hasPlan = planStagesRaw.length > 0;

    let stageGroups: Array<TimelineNodeWithExtras[]> = [];

    if (hasPlan) {
      const occurrenceCount = new Map<string, number>();
      const stageInstanceIds = planStagesRaw.map((stage) =>
        stage.map((rawId) => {
          const seen = occurrenceCount.get(rawId) ?? 0;
          occurrenceCount.set(rawId, seen + 1);
          return seen === 0 ? rawId : `${rawId}__${seen}`;
        })
      );
      const plannedSet = new Set(stageInstanceIds.flat());

      const orchestratorNode: TimelineNodeWithExtras = timelineById.get("orchestrator") ?? {
        id: "orchestrator",
        label: "Orchestrator",
        kind: "orchestrator",
        status: "idle",
      };

      const plannedStages: Array<TimelineNodeWithExtras[]> = stageInstanceIds
        .map((ids) =>
          ids.map(
            (id) =>
              timelineById.get(id) ?? {
                id,
                label: formatAgentLabel(id),
                kind: "specialist" as const,
                status: "idle" as const,
              }
          )
        )
        .filter((stage) => stage.length > 0);

      // Preserve runtime repeat nodes (e.g. coder__1) and any timeline node
      // not explicitly listed in executionPlan.
      const extraNodes = timelineList.filter(
        (agent) => agent.id !== "orchestrator" && agent.id !== "merger" && !plannedSet.has(agent.id)
      );
      const extraStages: Array<TimelineNodeWithExtras[]> = [];
      if (extraNodes.length > 0) {
        const extrasByDepth = new Map<number, TimelineNodeWithExtras[]>();
        for (const agent of extraNodes) {
          const bucketDepth =
            typeof agent.depth === "number" ? agent.depth : plannedStages.length + 1;
          const bucket = extrasByDepth.get(bucketDepth) ?? [];
          bucket.push(agent);
          extrasByDepth.set(bucketDepth, bucket);
        }
        for (const depth of Array.from(extrasByDepth.keys()).sort((a, b) => a - b)) {
          const group = extrasByDepth.get(depth);
          if (group && group.length > 0) extraStages.push(group);
        }
      }

      const mergerStage = timelineById.has("merger") ? [[timelineById.get("merger")!]] : [];

      stageGroups = [[orchestratorNode], ...plannedStages, ...extraStages, ...mergerStage].filter(
        (stage) => stage.length > 0
      );
    } else if (timelineList.length > 0) {
      const nodesByDepth = new Map<number, TimelineNodeWithExtras[]>();
      timelineList.forEach((agent, index) => {
        const depth = agent.depth ?? index;
        const bucket = nodesByDepth.get(depth) ?? [];
        bucket.push(agent);
        nodesByDepth.set(depth, bucket);
      });
      stageGroups = Array.from(nodesByDepth.keys())
        .sort((a, b) => a - b)
        .map((depth) => nodesByDepth.get(depth)!)
        .filter((stage) => stage.length > 0);
    }

    const maxDepth = stageGroups.length > 0 ? stageGroups.length - 1 : 0;
    const builtNodes: Node<AgentGraphNodeData>[] = [];

    stageGroups.forEach((stage, depth) => {
      const totalAtDepth = stage.length;
      stage.forEach((agent, indexAtDepth) => {
        const x = (indexAtDepth - (totalAtDepth - 1) / 2) * NODE_SPACING_X;
        builtNodes.push({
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
            tool: agent.tool ?? pendingToolApprovals?.[agent.id],
            onAction: (action) => {
              onAction(action);
            },
            // Exact node id only: repeat calls ("coder__1") must not inherit base node's live state.
            ...liveFields(live.nodes[agent.id]),
          },
          draggable: false,
        });
      });
    });

    const builtEdges: Edge[] = [];
    for (let i = 1; i < stageGroups.length; i++) {
      const prevStage = stageGroups[i - 1];
      const currStage = stageGroups[i];
      for (const source of prevStage) {
        for (const target of currStage) {
          const isActive = target.status === "running";
          builtEdges.push({
            id: `e-${source.id}-${target.id}`,
            source: source.id,
            target: target.id,
            type: "default",
            animated: isActive,
            style: {
              stroke: isActive ? "#7c3aed" : "#cfd3df",
              strokeWidth: isActive ? 2 : 1.5,
              strokeDasharray: isActive ? undefined : "4 4",
            },
          });
        }
      }
    }

    return { nodes: builtNodes, edges: builtEdges };
  }, [agentTimeline, executionPlan, onAction, live.nodes, pendingToolApprovals]);

  const layoutSignature = useMemo(
    () => nodes.map((n) => `${n.id}@${n.position.x},${n.position.y}`).join("|"),
    [nodes]
  );

  const isPaused = live.phase === "paused" || pendingApprovalNodes.length > 0;

  return (
    <div className="relative flex h-full min-w-0 flex-col overflow-hidden rounded-[18px] bg-transparent">
      <RunProgressBar
        live={live}
        executionPlan={executionPlan}
        agentTimeline={agentTimeline}
        isRunning={isRunning}
        onStop={onStop}
        workspaceId={workspaceId}
        connected={connected}
        pendingApprovalNodes={pendingApprovalNodes}
        pendingToolApprovals={pendingToolApprovals}
        onApprove={() => onAction("approve")}
        onDeny={() => onAction("deny")}
      />
      <div className="relative min-h-0 flex-1">
        <ReactFlowProvider>
          <FlowInner nodes={nodes} edges={edges} layoutSignature={layoutSignature} />
        </ReactFlowProvider>
      </div>

      <RunInputBar
        onRun={onRun}
        onStop={onStop}
        isRunning={isRunning}
        isPaused={isPaused}
        disabled={!connected}
        refineTargets={refineTargets}
        workspaceId={workspaceId}
      />
    </div>
  );
}