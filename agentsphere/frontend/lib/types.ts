// Common Status & Node Types
export type NodeStatus = "idle" | "pending" | "running" | "completed" | "error" | "cancelled";

export type ConnectionStatus = "connected" | "connecting" | "disconnected";

export type AgentRole = "CODER" | "RESEARCHER" | "ANALYST" | "REVIEWER" | (string & {});

export type AgentKind = "orchestrator" | "specialist" | "merger";
export type ExecutionPlan = Array<string | string[]>;

export interface ToolApprovalInfo {
  name: string;
  arguments?: Record<string, unknown>;
  fingerprint?: string;
}

// Live Canvas Timeline Node
export interface AgentTimelineNode {
  id: string;
  label: string;
  kind: AgentKind;
  status: NodeStatus;
  // NEW (visual only, all optional): none of these are required by the
  // backend contract. When absent, AgentGraphNode falls back to sensible
  // defaults so nothing breaks if the backend never sends them.
  codeName?: string; // e.g. "SYS-IN-01" — derived client-side if omitted
  description?: string; // short summary line shown on the card
  progress?: number; // 0-100, shown as a progress bar while status === "running"
  owner?: string; // shown on cards awaiting approval, e.g. "DB Admin"
  gated?: boolean; // false: paused only because a sibling in its step awaits approval
  depth?: number; // graph row: 0 = orchestrator, then one row per plan step
  tool?: ToolApprovalInfo; // populated when pausing for MCP tool approval
}

// Specialist Tab Data for OutputPanel
export interface SpecialistResult {
  id: string;
  label: string;
  output: string;
  // NEW (optional, display-only): a real filename if the backend ever sends
  // one. When absent, OutputPanel infers a display filename client-side from
  // `label`/`output` — see lib/inferFilename.ts. Nothing downstream depends
  // on this field existing.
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
  createdAt: number;
}

export interface WorkspaceEntry {
  id: string;
  name: string;
  path: string;
  kind: "file" | "folder";
  size?: number;
  content?: string;
}

// NEW: "Active Projects" list in the left drawer. This is a purely
// presentational grouping — it does not replace or alter the Workspace type
// or the workspace-switching logic in page.tsx/useAgentSocket.ts. Currently
// derived from `workspaces` client-side (see LeftDrawer); if the backend ever
// exposes real project metadata (version, live status) this is where it'd land.
export type ProjectStatus = "stable" | "active" | "attention";

export interface ProjectSummary {
  id: string;
  name: string;
  version: string;
  status: ProjectStatus;
}