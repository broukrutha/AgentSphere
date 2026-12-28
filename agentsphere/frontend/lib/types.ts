// Common Status & Node Types
export type NodeStatus = "idle" | "pending" | "running" | "completed" | "error" | "cancelled" | "skipped";

export type ConnectionStatus = "connected" | "connecting" | "disconnected";

export type AgentKind = "orchestrator" | "specialist" | "merger";
export type ExecutionPlan = Array<string | string[]>;

/** A tool an agent wants to use, sent with the request for approval. */
export interface ToolRequest {
  tool?: string;
  arguments?: unknown;
}

// Live Canvas Timeline Node
export interface AgentTimelineNode {
  id: string;
  label: string;
  kind: AgentKind;
  status: NodeStatus;
  owner?: string; // set when the step needs approval, e.g. "DB Admin"
  gated?: boolean; // false: paused only because a sibling in its step awaits approval
  tool?: ToolRequest; // set while it waits for approval to use a tool
  asked?: number; // how many times it has asked for approval
  depth?: number; // graph row: 0 = orchestrator, then one row per plan step
}

// Specialist Tab Data for OutputPanel
export interface SpecialistResult {
  id: string;
  label: string;
  output: string;
  // A real filename, if the backend sends one. Otherwise the output panel
  // infers one from the label and output (lib/inferFilename.ts).
  filename?: string;
}

// System Logs for EventTerminal
export interface LogEntry {
  id: string;
  timestamp: string;
  level: "info" | "success" | "error";
  message: string;
}

// Workspace File & State Types
export interface Workspace {
  id: string;
  name: string;
  /** When it last ran, in ms; 0 before its first run. */
  usedAt: number;
}

export interface WorkspaceEntry {
  id: string;
  name: string;
  path: string;
  kind: "file" | "folder";
  size?: number;
  content?: string;
  excluded?: boolean;
  unavailable?: string;
  generated?: boolean;
}
