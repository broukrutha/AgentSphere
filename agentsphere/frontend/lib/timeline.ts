import { agentLabel, baseAgentId } from "@/lib/agents";
import type { AgentTimelineNode, NodeStatus, ToolRequest } from "@/lib/types";

const OVER: NodeStatus[] = ["completed", "skipped"];

export function getAgentKind(node: string): AgentTimelineNode["kind"] {
  if (node === "orchestrator") return "orchestrator";
  if (node === "merger") return "merger";
  return "specialist";
}

/** What a NODE_UPDATE message says about one agent. */
export interface NodeReport {
  node: string;
  status: NodeStatus;
  owner?: string;
  depth?: number;
  gated?: boolean;
  tool?: ToolRequest | null;
}

const callsOf = (timeline: AgentTimelineNode[], node: string) => timeline.filter((item) => baseAgentId(item.id) === node);

/** The id of an agent's latest entry: "coder", or "coder__1" the second time. */
export function currentCall(timeline: AgentTimelineNode[], node: string): string {
  const calls = callsOf(timeline, node);
  return calls[calls.length - 1]?.id ?? node;
}

/**
 * Applies one report to the timeline. The backend names agents, not calls, so
 * a report belongs to the agent's latest entry. An agent that starts again
 * after it was done gets an entry of its own ("coder__1"): its earlier result
 * stays, and what follows is about the new one. A call that failed or was
 * stopped has no result to keep, so trying it again goes on in the same entry.
 */
export function applyReport(timeline: AgentTimelineNode[], report: NodeReport): AgentTimelineNode[] {
  const { node, status } = report;
  const calls = callsOf(timeline, node);
  const latest = calls[calls.length - 1];
  const asks = status === "pending";
  // What an approval is for, and which request it is: an agent can ask again
  // about its next tool without running in between.
  const request = (before = 0) => ({
    gated: asks ? report.gated : undefined,
    tool: asks ? (report.tool ?? undefined) : undefined,
    asked: before + (asks && report.gated !== false ? 1 : 0),
  });

  const again = latest && OVER.includes(latest.status) && (status === "running" || asks);
  if (latest && !again) {
    return timeline.map((item) =>
      item === latest
        ? { ...item, status, owner: report.owner ?? item.owner, ...request(item.asked), depth: report.depth ?? item.depth }
        : item
    );
  }
  return [
    ...timeline,
    {
      id: latest ? `${node}__${calls.length}` : node,
      label: agentLabel(node),
      kind: getAgentKind(node),
      status,
      owner: report.owner,
      ...request(),
      depth: report.depth,
    },
  ];
}
