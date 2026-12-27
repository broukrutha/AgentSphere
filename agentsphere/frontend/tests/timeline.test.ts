import { describe, expect, it } from "vitest";
import { buildStory, stepsOf, trackAsks } from "@/lib/story";
import { applyReport, type NodeReport } from "@/lib/timeline";
import type { AgentTimelineNode } from "@/lib/types";

const tell = (from: AgentTimelineNode[], ...reports: NodeReport[]) => reports.reduce(applyReport, from);
const shape = (timeline: AgentTimelineNode[]) => timeline.map(({ id, status }) => `${id} ${status}`);

describe("applyReport", () => {
  it("adds an agent once and follows it", () => {
    const timeline = tell([], { node: "coder", status: "running", depth: 1 }, { node: "coder", status: "completed" });
    expect(shape(timeline)).toEqual(["coder completed"]);
    expect(timeline[0]).toMatchObject({ label: "Coder", kind: "specialist", depth: 1 });
  });

  it("keeps a finished call when the agent starts again", () => {
    const timeline = tell(
      [],
      { node: "coder", status: "running" },
      { node: "coder", status: "completed" },
      { node: "coder", status: "running" },
      { node: "coder", status: "completed" },
      { node: "coder", status: "running" }
    );
    expect(shape(timeline)).toEqual(["coder completed", "coder__1 completed", "coder__2 running"]);
  });

  it("puts a question to the call that is asking, not to the earlier one", () => {
    const timeline = tell(
      [],
      { node: "coder", status: "running" },
      { node: "coder", status: "completed" },
      { node: "coder", status: "running" },
      { node: "coder", status: "pending", owner: "Reviewer", gated: true }
    );
    expect(shape(timeline)).toEqual(["coder completed", "coder__1 pending"]);
    expect(timeline[1]).toMatchObject({ owner: "Reviewer", gated: true, asked: 1 });
  });

  it("goes on in the same entry after an approval", () => {
    const timeline = tell(
      [],
      { node: "coder", status: "running" },
      { node: "coder", status: "pending", gated: true },
      { node: "coder", status: "running" },
      { node: "coder", status: "pending", gated: true, tool: { tool: "write" } }
    );
    expect(shape(timeline)).toEqual(["coder pending"]);
    expect(timeline[0].asked).toBe(2);
    expect(timeline[0].tool?.tool).toBe("write");
  });

  it("does not count waiting beside a gated agent as a question", () => {
    expect(tell([], { node: "strategist", status: "pending", gated: false })[0].asked).toBe(0);
  });

  it("tries a failed or stopped call again in its own entry, and gives a skipped one a new one", () => {
    const after = (status: "error" | "cancelled" | "skipped") =>
      shape(tell([], { node: "coder", status: "running" }, { node: "coder", status }, { node: "coder", status: "running" }));
    expect(after("error")).toEqual(["coder running"]);
    expect(after("cancelled")).toEqual(["coder running"]);
    expect(after("skipped")).toEqual(["coder skipped", "coder__1 running"]);
  });

  it("does not mix up agents whose names start alike", () => {
    expect(shape(tell([], { node: "data", status: "completed" }, { node: "data_analyst", status: "running" }))).toEqual([
      "data completed",
      "data_analyst running",
    ]);
  });
});

it("a refined agent's question reaches the story", () => {
  const before = tell([], { node: "coder", status: "running" }, { node: "coder", status: "completed" }, { node: "merger", status: "completed" });
  const earlier = new Set(before.map(({ id }) => id));
  const plan = ["coder"];
  const working = tell(before, { node: "coder", status: "running" });
  const waiting = tell(working, { node: "coder", status: "pending", owner: "Reviewer", gated: true });

  const first = stepsOf(working, plan, earlier);
  const steps = stepsOf(waiting, plan, earlier);
  const asks = trackAsks(trackAsks([], first, []), steps, first);
  const beats = buildStory({ steps, asks, merging: false, phase: "paused" });
  expect(beats[beats.length - 1]).toMatchObject({ kind: "ask", ids: ["coder__1"] });
});
