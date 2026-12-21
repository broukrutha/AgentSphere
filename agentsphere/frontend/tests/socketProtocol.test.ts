import { describe, expect, it } from "vitest";
import {
  addSpecialistResult,
  appendLog,
  applyNodeUpdate,
  isConnectableWorkspaceId,
  parseApprovals,
  planStageIds,
  reconnectDelay,
  resultsFromValues,
  shouldReconnect,
  timelineFromRehydrate,
  toolCallLog,
} from "@/lib/socketProtocol";
import type { AgentTimelineNode, LogEntry } from "@/lib/types";

describe("workspace ids", () => {
  it("never connects with the SSR placeholder or invalid ids", () => {
    expect(isConnectableWorkspaceId("ws_pending")).toBe(false);
    expect(isConnectableWorkspaceId("")).toBe(false);
    expect(isConnectableWorkspaceId("a/b")).toBe(false);
    expect(isConnectableWorkspaceId("ws_123e4567-e89b")).toBe(true);
  });
});

describe("reconnect policy", () => {
  it("backs off exponentially with jitter and a cap", () => {
    expect(reconnectDelay(0, () => 0)).toBe(250);
    expect(reconnectDelay(0, () => 1)).toBe(500);
    expect(reconnectDelay(3, () => 1)).toBe(4000);
    expect(reconnectDelay(20, () => 1)).toBe(15000);
  });

  it("does not retry auth or policy closes", () => {
    expect(shouldReconnect(4401)).toBe(false);
    expect(shouldReconnect(1008)).toBe(false);
    expect(shouldReconnect(1000)).toBe(false);
    expect(shouldReconnect(1006)).toBe(true);
    expect(shouldReconnect(1013)).toBe(true);
  });
});

describe("logs", () => {
  it("keeps only the newest entries", () => {
    let logs: LogEntry[] = [];
    for (let i = 0; i < 7; i += 1) {
      logs = appendLog(logs, { id: `${i}`, timestamp: "", level: "info", message: `m${i}` }, 5);
    }
    expect(logs.map((l) => l.message)).toEqual(["m2", "m3", "m4", "m5", "m6"]);
  });
});

describe("resultsFromValues", () => {
  it("pairs names and outputs by index without borrowing another agent's output", () => {
    expect(resultsFromValues(["coder", "strategist"], ["code"])).toEqual([
      { id: "coder", label: "Coder", output: "code" },
      { id: "strategist", label: "Strategist", output: "" },
    ]);
  });

  it("gives repeated agents distinct ids", () => {
    const results = resultsFromValues(["coder", "coder"], ["a", "b"]);
    expect(results.map((r) => r.id)).toEqual(["coder", "coder__1"]);
    expect(results[1].label).toBe("Coder (2)");
  });

  it("accepts a comma-separated legacy name string", () => {
    expect(resultsFromValues("coder, qa_reviewer", ["a", "b"]).map((r) => r.label)).toEqual([
      "Coder",
      "Qa Reviewer",
    ]);
  });

  it("ignores junk", () => {
    expect(resultsFromValues(undefined, undefined)).toEqual([]);
  });
});

describe("timeline", () => {
  it("rehydrates and validates nodes", () => {
    const nodes = timelineFromRehydrate([
      { id: "orchestrator", label: "Orchestrator", kind: "orchestrator", status: "completed", depth: 0 },
      { id: "coder", status: "pending", owner: "Reviewer", depth: 1 },
      { id: "coder__1", status: "weird" },
      { nope: true },
    ]);
    expect(nodes).toHaveLength(3);
    expect(nodes[1]).toMatchObject({ id: "coder", label: "Coder", kind: "specialist", status: "pending" });
    expect(nodes[2]).toMatchObject({ label: "Coder", status: "completed" });
  });

  it("updates the latest entry of a node and clears the reviewer badge", () => {
    let timeline: AgentTimelineNode[] = [];
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "pending", owner: "Reviewer", depth: 1 });
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "running" });
    expect(timeline).toEqual([
      { id: "coder", label: "Coder", kind: "specialist", status: "running", owner: undefined, depth: 1 },
    ]);
  });

  it("adds a second entry when a completed agent runs again", () => {
    let timeline: AgentTimelineNode[] = [];
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "running", depth: 1 });
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "completed" });
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "running", depth: 3 });
    timeline = applyNodeUpdate(timeline, { node: "coder", status: "completed" });
    expect(timeline.map((n) => [n.id, n.status, n.depth])).toEqual([
      ["coder", "completed", 1],
      ["coder__1", "completed", 3],
    ]);
  });

  it("names repeated plan steps like the timeline does", () => {
    expect(planStageIds(["coder", ["strategist", "coder"], "coder"])).toEqual([
      ["coder"],
      ["strategist", "coder__1"],
      ["coder__2"],
    ]);
  });
});

describe("approvals and tool calls", () => {
  it("keeps only well-formed approvals", () => {
    const approvals = parseApprovals([
      { interrupt_id: "i1", node: "coder", kind: "node" },
      { node: "coder" },
      "junk",
    ]);
    expect(approvals).toEqual([{ interrupt_id: "i1", node: "coder", kind: "node" }]);
    expect(parseApprovals(null)).toEqual([]);
  });

  it("formats tool calls for the terminal", () => {
    expect(toolCallLog({ tool: "docs__search", status: "ok", ms: 12, arguments: { q: "x" } })).toEqual({
      message: 'Tool docs__search [ok] 12ms {"q":"x"}',
      level: "success",
    });
    expect(toolCallLog({ tool: "t", status: "denied" }).level).toBe("warning");
    expect(toolCallLog({ tool: "t", status: "error", arguments: { a: "x".repeat(300) } }).message).toContain("…");
  });

  it("adds specialist tabs for repeated runs", () => {
    const tabs = addSpecialistResult(addSpecialistResult([], "coder", "a"), "coder", "b");
    expect(tabs.map((t) => [t.id, t.label])).toEqual([
      ["coder", "Coder"],
      ["coder__1", "Coder (2)"],
    ]);
  });
});
