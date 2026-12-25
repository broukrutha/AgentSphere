import { describe, expect, it } from "vitest";
import type { Node } from "@xyflow/react";
import { connectSteps, layoutSteps, reconcileNodes } from "@/lib/graphLayout";
import type { AgentTimelineNode, NodeStatus } from "@/lib/types";

const step = (id: string, status: NodeStatus, extra: Partial<AgentTimelineNode> = {}): AgentTimelineNode => ({
  id,
  label: id,
  kind: id === "orchestrator" ? "orchestrator" : id === "merger" ? "merger" : "specialist",
  status,
  ...extra,
});

describe("layoutSteps", () => {
  it("shows planned steps before they start, with parallel steps side by side", () => {
    const placed = layoutSteps([step("orchestrator", "completed")], [["web_researcher", "strategist"], "coder"]);
    expect(placed.map((p) => [p.agent.id, p.depth, p.agent.status])).toEqual([
      ["orchestrator", 0, "completed"],
      ["web_researcher", 1, "idle"],
      ["strategist", 1, "idle"],
      ["coder", 2, "idle"],
    ]);
    const [, left, right, coder] = placed;
    expect(left.y).toBe(right.y);
    expect(left.x).toBe(-right.x);
    expect(coder.x).toBe(0);
    expect(placed[0].isFirst).toBe(true);
    expect(coder.isLast).toBe(true);
  });

  it("gives an agent planned twice one card per call", () => {
    const placed = layoutSteps(
      [step("orchestrator", "completed"), step("coder", "completed"), step("coder__1", "running")],
      ["coder", "qa_reviewer", "coder"]
    );
    expect(placed.map((p) => [p.agent.id, p.agent.status])).toEqual([
      ["orchestrator", "completed"],
      ["coder", "completed"],
      ["qa_reviewer", "idle"],
      ["coder__1", "running"],
    ]);
  });

  it("falls back to each step's own depth without a plan", () => {
    const placed = layoutSteps(
      [step("merger", "completed", { depth: 2 }), step("orchestrator", "completed", { depth: 0 }), step("coder", "completed", { depth: 1 })],
      []
    );
    expect(placed.map((p) => p.agent.id)).toEqual(["orchestrator", "coder", "merger"]);
  });
});

describe("connectSteps", () => {
  it("fans out and in, and lights the edges of steps that run or ran", () => {
    const edges = connectSteps(
      [step("orchestrator", "completed"), step("web_researcher", "completed"), step("strategist", "running")],
      [["web_researcher", "strategist"], "coder"]
    );
    expect(edges.map((e) => [e.source, e.target, e.state])).toEqual([
      ["orchestrator", "web_researcher", "done"],
      ["orchestrator", "strategist", "active"],
      ["web_researcher", "coder", "idle"],
      ["strategist", "coder", "idle"],
    ]);
    expect(new Set(edges.map((e) => e.id)).size).toBe(edges.length);
  });
});

describe("reconcileNodes", () => {
  const node = (id: string, data: Record<string, unknown>, extra: Partial<Node> = {}): Node => ({
    id,
    position: { x: 0, y: 0 },
    data,
    ...extra,
  });

  // React Flow hides a node without `measured`: losing it made the whole graph
  // blink on every streamed token.
  it("keeps the measurement when data changes", () => {
    const before = [node("coder", { tail: "a" }, { measured: { width: 248, height: 100 } })];
    const [after] = reconcileNodes(before, [node("coder", { tail: "ab" })]);
    expect(after.measured).toEqual({ width: 248, height: 100 });
    expect(after.data).toEqual({ tail: "ab" });
  });

  it("returns the same objects when nothing changed, so nothing re-renders", () => {
    const before = [node("a", { x: 1 }), node("b", { x: 2 })];
    expect(reconcileNodes(before, [node("a", { x: 1 }), node("b", { x: 2 })])).toBe(before);
    const after = reconcileNodes(before, [node("a", { x: 1 }), node("b", { x: 3 })]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });

  it("leaves a card where the user dragged it", () => {
    const before = [node("a", {}, { position: { x: 500, y: 40 } })];
    const next = [node("a", { changed: true })];
    expect(reconcileNodes(before, next, new Set(["a"]))[0].position).toEqual({ x: 500, y: 40 });
    expect(reconcileNodes(before, next)[0].position).toEqual({ x: 0, y: 0 });
  });

  it("adds and removes nodes", () => {
    const before = [node("a", {}), node("b", {})];
    expect(reconcileNodes(before, [node("a", {}), node("c", {})]).map((n) => n.id)).toEqual(["a", "c"]);
    expect(reconcileNodes(before, [node("a", {})])).toHaveLength(1);
  });
});
