"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useNodesInitialized,
  useReactFlow,
  type NodeChange,
} from "@xyflow/react";
// React Flow needs this stylesheet at runtime.
import "@xyflow/react/dist/style.css";
import { Crosshair, Maximize, Minus, Plus } from "lucide-react";

import AgentGraphNode, { type AgentGraphNodeData, type AgentNode } from "./AgentGraphNode";
import CanvasHero from "./CanvasHero";
import FlowEdge, { type AgentEdge } from "./FlowEdge";
import RunInputBar, { type PromptDraft } from "./RunInputBar";
import RunProgressBar from "./RunProgressBar";
import { useHandoff } from "@/hooks/useHandoff";
import { agentLabel, baseAgentId } from "@/lib/agents";
import { connectSteps, layoutSteps, reconcileNodes } from "@/lib/graphLayout";
import { prettyActivity, type LiveNode, type LiveRun } from "@/lib/liveRun";
import { prefersReducedMotion } from "@/lib/motion";
import type { AgentTimelineNode, ExecutionPlan } from "@/lib/types";

const nodeTypes = { agentNode: AgentGraphNode };
const edgeTypes = { flow: FlowEdge };

const MIN_ZOOM = 0.3;

interface CenterCanvasProps {
  agentTimeline: AgentTimelineNode[];
  executionPlan: ExecutionPlan;
  isRunning: boolean;
  connected: boolean;
  /** False until the workspace's saved state has arrived. */
  ready: boolean;
  onRun: (prompt: string, rerunTarget?: string) => void;
  refineTargets?: string[];
  onAction: (action: "approve" | "deny") => void;
  live: LiveRun;
  onStop: () => void;
  /** Set while the result is not on screen. */
  onShowResult?: () => void;
}

// The last line a step is writing, for its card (whole text is in the Live tab).
// Markdown markers go; characters that also mean something in code stay.
function tailOf(text: string): string | undefined {
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed) return undefined;
  const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).replace(/^[\s>#|*-]+(?=\S)|\*\*|`/g, "").trim();
  const shown = line || trimmed.slice(-120);
  return shown.length > 120 ? "…" + shown.slice(-120) : shown;
}

function liveFields(node: LiveNode | undefined): Partial<AgentGraphNodeData> {
  if (!node) return {};
  // Search progress while a researcher is still searching; afterwards the bar
  // goes back to an indeterminate sweep while it writes.
  const searching = ["plan", "search", "sources"].includes(node.phase ?? "");
  const total = searching ? Math.max(node.plannedQueries.length, node.searches.length) : 0;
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
    searchesTotal: total,
    searchesDone: total ? node.searches.filter((s) => s.status !== "running").length : 0,
  };
}

const easeOut = (t: number) => 1 - Math.pow(1 - t, 4);

interface GraphProps {
  nodes: AgentNode[];
  edges: AgentEdge[];
  onNodesChange: (changes: NodeChange<AgentNode>[]) => void;
  /** Steps working (or waiting for a decision) right now, with their siblings. */
  focusIds: string[];
  isRunning: boolean;
  /** Whether the run bar covers the top of the canvas. */
  underBar: boolean;
}

/**
 * The graph and its camera. During a run the camera follows the step that is
 * working; when the run ends it pulls back to show the whole path. Panning or
 * zooming by hand takes over until "Follow the run" is pressed.
 */
function Graph({ nodes, edges, onNodesChange, focusIds, isRunning, underBar }: GraphProps) {
  const { fitView, zoomIn, zoomOut } = useReactFlow<AgentNode, AgentEdge>();
  // False while a node has not been measured yet. Fitting before that would
  // ignore it, which is how finished runs ended up half off screen.
  const measured = useNodesInitialized();
  const [following, setFollowing] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const nodeIds = nodes.map((n) => n.id).join(",");
  const focusKey = isRunning ? focusIds.join(",") : "";

  const frame = useCallback(
    (duration = 700) => {
      const targets = focusKey ? focusKey.split(",").map((id) => ({ id })) : undefined;
      const wide = (boxRef.current?.clientWidth ?? 0) >= 640;
      void fitView({
        nodes: targets,
        // Clear of the run bar, the prompt bar and (on wide screens) the view buttons.
        padding: { top: underBar ? "68px" : "20px", bottom: "128px", left: wide ? "28px" : "14px", right: wide ? "64px" : "14px" },
        minZoom: targets ? 0.55 : MIN_ZOOM,
        maxZoom: 1,
        duration: prefersReducedMotion() ? 0 : duration,
        ease: easeOut,
      });
    },
    [fitView, focusKey, underBar]
  );

  useEffect(() => {
    if (isRunning) setFollowing(true);
  }, [isRunning]);

  // The first cards appear where they belong; only later changes glide.
  const framed = useRef(false);
  useEffect(() => {
    if (!nodeIds) framed.current = false;
    else if (measured && following) {
      frame(framed.current ? undefined : 0);
      framed.current = true;
    }
  }, [measured, following, nodeIds, frame]);

  // Opening a side panel or rotating a phone changes the space available.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !following) return;
    let timer: ReturnType<typeof setTimeout>;
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      clearTimeout(timer);
      timer = setTimeout(() => frame(300), 120);
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [following, frame]);

  const zoomTime = { duration: prefersReducedMotion() ? 0 : 200 };

  return (
    <div ref={boxRef} className="absolute inset-0 overflow-hidden rounded-[14px]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        // Only moves made by the user carry an event.
        onMoveStart={(event) => {
          if (event) setFollowing(false);
        }}
        proOptions={{ hideAttribution: true }}
        nodesConnectable={false}
        // Cards have nothing to activate; their buttons take focus themselves.
        nodesFocusable={false}
        panOnScroll
        zoomOnScroll={false}
        minZoom={MIN_ZOOM}
        maxZoom={1.5}
      />
      {nodes.length > 0 && (
        <div className="floating absolute right-0 top-1/2 z-10 flex -translate-y-1/2 flex-col p-1 max-sm:hidden" role="group" aria-label="Canvas view">
          <button type="button" className="icon-btn" aria-label="Zoom in" title="Zoom in" onClick={() => { setFollowing(false); void zoomIn(zoomTime); }}>
            <Plus size={15} aria-hidden />
          </button>
          <button type="button" className="icon-btn" aria-label="Zoom out" title="Zoom out" onClick={() => { setFollowing(false); void zoomOut(zoomTime); }}>
            <Minus size={15} aria-hidden />
          </button>
          <button
            type="button"
            className={`icon-btn ${following ? "!text-accent-fg" : ""}`}
            aria-label={isRunning ? "Follow the run" : "Show the whole graph"}
            title={isRunning ? "Follow the run" : "Show the whole graph"}
            aria-pressed={isRunning ? following : undefined}
            onClick={() => {
              setFollowing(true);
              frame();
            }}
          >
            {isRunning ? <Crosshair size={15} aria-hidden /> : <Maximize size={14} aria-hidden />}
          </button>
        </div>
      )}
    </div>
  );
}

export default function CenterCanvas({
  agentTimeline,
  executionPlan,
  isRunning,
  connected,
  ready,
  onRun,
  refineTargets,
  onAction,
  live,
  onStop,
  onShowResult,
}: CenterCanvasProps) {
  const [draft, setDraft] = useState<PromptDraft | undefined>();

  const computed = useMemo<AgentNode[]>(
    () =>
      layoutSteps(agentTimeline, executionPlan).map(({ agent, depth, x, y, isFirst, isLast }) => ({
        id: agent.id,
        type: "agentNode",
        position: { x, y },
        data: {
          label: agent.label,
          kind: agent.kind,
          status: agent.status,
          depth,
          isFirst,
          isLast,
          needsApproval: agent.status === "pending" && Boolean(agent.owner) && agent.gated !== false,
          gated: agent.gated,
          onAction,
          // Repeat calls ("coder__1") stream under the agent's own name.
          ...liveFields(live.nodes[agent.id] ?? live.nodes[baseAgentId(agent.id)]),
        },
      })),
    [agentTimeline, executionPlan, onAction, live.nodes]
  );

  const [nodes, setNodes] = useState<AgentNode[]>([]);
  const moved = useRef(new Set<string>());
  useEffect(() => {
    // A new run starts from the orchestrator alone: forget manual positions.
    if (computed.length <= 1) moved.current.clear();
    setNodes((previous) => reconcileNodes(previous, computed, moved.current));
  }, [computed]);

  const onNodesChange = useCallback((changes: NodeChange<AgentNode>[]) => {
    for (const change of changes) {
      if (change.type === "position" && change.dragging) moved.current.add(change.id);
    }
    setNodes((previous) => applyNodeChanges(changes, previous));
  }, []);

  const edges = useMemo<AgentEdge[]>(
    () =>
      connectSteps(agentTimeline, executionPlan).map(({ state, depth, ...edge }) => ({
        ...edge,
        type: "flow",
        data: { state, depth },
        focusable: false,
      })),
    [agentTimeline, executionPlan]
  );

  // A parallel step is framed whole, not one card at a time.
  const busyRows = new Set(
    computed.filter(({ data }) => data.status === "running" || data.status === "pending").map(({ data }) => data.depth)
  );
  const focusIds = computed.filter(({ data }) => busyRows.has(data.depth)).map(({ id }) => id);
  const waiting = agentTimeline
    .filter((agent) => agent.status === "pending" && agent.owner && agent.gated !== false)
    .map((agent) => agentLabel(agent.id));
  // A reopened workspace can be waiting for an answer before any live message.
  const paused = live.phase === "paused" || (live.phase === "idle" && waiting.length > 0);
  const empty = agentTimeline.length === 0 && !isRunning;

  // From here on, "loading" no longer means "a first visit".
  useEffect(() => {
    if (ready) window.document.documentElement.classList.remove("first-visit");
  }, [ready]);

  const rootRef = useRef<HTMLDivElement>(null);
  const depart = useHandoff(rootRef, nodes.length > 0);
  const run: typeof onRun = (...args) => {
    depart();
    onRun(...args);
  };

  return (
    <div ref={rootRef} className="relative h-full min-w-0">
      <RunProgressBar
        live={live}
        executionPlan={executionPlan}
        agentTimeline={agentTimeline}
        isRunning={isRunning}
        isPaused={paused}
        waiting={waiting}
        onAction={onAction}
        onStop={onStop}
        onShowResult={onShowResult}
      />

      <ReactFlowProvider>
        <Graph nodes={nodes} edges={edges} onNodesChange={onNodesChange} focusIds={focusIds} isRunning={isRunning} underBar={isRunning || live.phase !== "idle"} />
      </ReactFlowProvider>

      {/* Only seen when loading is slow: it fades in after a moment. */}
      {!ready && (
        <div className="late-notice first-visit-hidden absolute inset-0 flex items-center justify-center pb-[104px] text-[13px] text-ink-muted" role="status">
          Loading the workspace…
        </div>
      )}

      {/* While loading, CSS shows this on a first visit only (see headScript). */}
      {empty && (
        <div data-pending={!ready} className="hero-slot absolute inset-0 z-10 flex justify-center overflow-y-auto pb-[120px] pt-4">
          <div className="my-auto flex w-full justify-center">
            <CanvasHero ready={ready} onPick={(text) => setDraft({ text })} />
          </div>
        </div>
      )}

      <RunInputBar
        onRun={run}
        onStop={onStop}
        isRunning={isRunning}
        isPaused={paused}
        disabled={!connected}
        refineTargets={refineTargets}
        draft={draft}
      />
    </div>
  );
}
