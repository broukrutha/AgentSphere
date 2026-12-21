/**
 * Pure helpers for the workspace WebSocket protocol (no React, no DOM), so
 * the parts that are easy to get wrong are unit-tested in isolation.
 * Message shapes are documented in the README ("WebSocket protocol").
 */
import type {
  AgentTimelineNode,
  LogEntry,
  NodeStatus,
  PendingApproval,
  SpecialistResult,
} from "@/lib/types";

export const MAX_LOG_ENTRIES = 500;
export const PLACEHOLDER_WORKSPACE_ID = "ws_pending";
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Close codes the server uses to say "do not reconnect". */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_POLICY_VIOLATION = 1008;

export function isConnectableWorkspaceId(id: string | null | undefined): id is string {
  return !!id && id !== PLACEHOLDER_WORKSPACE_ID && WORKSPACE_ID_RE.test(id);
}

export function formatLabel(name: string): string {
  return name.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

export function getAgentKind(nodeName: string): AgentTimelineNode["kind"] {
  if (nodeName === "orchestrator") return "orchestrator";
  if (nodeName === "merger") return "merger";
  return "specialist";
}

/** Exponential backoff with full jitter, capped. attempt starts at 0. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = 500;
  const cap = 15_000;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

export function shouldReconnect(code: number): boolean {
  return code !== CLOSE_UNAUTHORIZED && code !== CLOSE_POLICY_VIOLATION && code !== 1000;
}

export function appendLog(logs: LogEntry[], entry: LogEntry, max: number = MAX_LOG_ENTRIES): LogEntry[] {
  const next = [...logs, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => (typeof v === "string" ? v : String(v ?? "")));
  if (typeof value === "string" && value) return value.split(",").map((s) => s.trim());
  return [];
}

/** Pair specialist names with their outputs by index. A missing output is
 * empty; it is never filled with another agent's output. */
export function resultsFromValues(names: unknown, outputs: unknown): SpecialistResult[] {
  const nameList = asStringList(names);
  const outputList = Array.isArray(outputs) ? outputs : typeof outputs === "string" ? [outputs] : [];
  const seen: Record<string, number> = {};
  return nameList.map((name, i) => {
    const count = seen[name] ?? 0;
    seen[name] = count + 1;
    return {
      id: count === 0 ? name : `${name}__${count}`,
      label: count === 0 ? formatLabel(name) : `${formatLabel(name)} (${count + 1})`,
      output: typeof outputList[i] === "string" ? (outputList[i] as string) : "",
    };
  });
}

const NODE_STATUSES: NodeStatus[] = ["idle", "pending", "running", "completed", "error"];

function asStatus(value: unknown, fallback: NodeStatus = "completed"): NodeStatus {
  return NODE_STATUSES.includes(value as NodeStatus) ? (value as NodeStatus) : fallback;
}

interface RawTimelineNode {
  id?: unknown;
  label?: unknown;
  kind?: unknown;
  status?: unknown;
  depth?: unknown;
  owner?: unknown;
}

export function timelineFromRehydrate(timeline: unknown): AgentTimelineNode[] {
  if (!Array.isArray(timeline)) return [];
  return timeline
    .filter((node): node is RawTimelineNode => !!node && typeof node === "object" && typeof node.id === "string")
    .map((node) => {
      const id = node.id as string;
      const baseName = id.split("__")[0];
      const kind = node.kind === "orchestrator" || node.kind === "merger" || node.kind === "specialist"
        ? node.kind
        : getAgentKind(baseName);
      return {
        id,
        label: typeof node.label === "string" ? node.label : formatLabel(baseName),
        kind,
        status: asStatus(node.status),
        depth: typeof node.depth === "number" ? node.depth : undefined,
        owner: typeof node.owner === "string" ? node.owner : undefined,
      };
    });
}

export function parseApprovals(value: unknown): PendingApproval[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (a): a is PendingApproval =>
      !!a && typeof a === "object" && typeof a.interrupt_id === "string" && typeof a.node === "string"
  );
}

export interface NodeUpdate {
  node: string;
  status: NodeStatus;
  owner?: string;
  depth?: number;
}

/** Apply one NODE_UPDATE to the canvas timeline. A node that already
 * completed and starts running again (the same specialist called twice in
 * one run) gets its own entry instead of overwriting the first one. */
export function applyNodeUpdate(prev: AgentTimelineNode[], update: NodeUpdate): AgentTimelineNode[] {
  const { node, status, owner, depth } = update;
  // Update the most recent entry for this node (repeat entries are "node__N").
  let index = -1;
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    if (prev[i].id === node || prev[i].id.startsWith(`${node}__`)) {
      index = i;
      break;
    }
  }
  if (index >= 0 && !(status === "running" && prev[index].status === "completed")) {
    const next = [...prev];
    next[index] = {
      ...next[index],
      status,
      owner: status === "pending" ? owner ?? next[index].owner : owner,
      depth: depth ?? next[index].depth,
    };
    return next;
  }
  const repeat = prev.filter((item) => item.id === node || item.id.startsWith(`${node}__`)).length;
  return [
    ...prev,
    {
      id: repeat === 0 ? node : `${node}__${repeat}`,
      label: formatLabel(node),
      kind: getAgentKind(node),
      status,
      owner,
      depth,
    },
  ];
}

/** Add a completed specialist's output as a new tab (repeat calls get their own). */
export function addSpecialistResult(prev: SpecialistResult[], node: string, output: string): SpecialistResult[] {
  const repeat = prev.filter((item) => item.id === node || item.id.startsWith(`${node}__`)).length;
  return [
    ...prev,
    {
      id: repeat === 0 ? node : `${node}__${repeat}`,
      label: repeat === 0 ? formatLabel(node) : `${formatLabel(node)} (${repeat + 1})`,
      output,
    },
  ];
}

/** Execution plan as rows of unique node ids. An agent that appears in
 * several steps gets "name", "name__1", "name__2"..., the same ids the
 * timeline uses for repeat runs, so canvas node ids never collide. */
export function planStageIds(plan: ReadonlyArray<string | string[]>): string[][] {
  const seen: Record<string, number> = {};
  return plan.map((stage) =>
    (Array.isArray(stage) ? stage : [stage]).map((name) => {
      const count = seen[name] ?? 0;
      seen[name] = count + 1;
      return count === 0 ? name : `${name}__${count}`;
    })
  );
}

export interface ToolCallInfo {
  tool: string;
  arguments?: unknown;
  status: string; // "ok" | "error" | "denied" | "tools_unsupported"
  ms?: number;
}

export function toolCallLog(call: ToolCallInfo): { message: string; level: LogEntry["level"] } {
  const args = JSON.stringify(call.arguments ?? {});
  const shown = args.length > 160 ? `${args.slice(0, 160)}…` : args;
  const level: LogEntry["level"] = call.status === "ok" ? "success" : call.status === "denied" ? "warning" : "error";
  return { message: `Tool ${call.tool} [${call.status}] ${call.ms ?? 0}ms ${shown}`, level };
}

export function noticeLevel(level: unknown): LogEntry["level"] {
  if (level === "error") return "error";
  if (level === "warning") return "warning";
  if (level === "success") return "success";
  return "info";
}
