import { describe, expect, it } from "vitest";
import { answerAsk, buildStory, namesOf, stepWord, stepsOf, trackAsks, upcomingWords, type Ask } from "@/lib/story";
import type { AgentTimelineNode, ExecutionPlan, NodeStatus } from "@/lib/types";

const node = (id: string, status: NodeStatus, extra: Partial<AgentTimelineNode> = {}): AgentTimelineNode => ({
  id,
  label: id,
  kind: id === "orchestrator" ? "orchestrator" : id.startsWith("merger") ? "merger" : "specialist",
  status,
  ...extra,
});
const waiting = (id: string, extra: Partial<AgentTimelineNode> = {}) => node(id, "pending", { owner: "Reviewer", gated: true, ...extra });
const PLAN: ExecutionPlan = [["web_researcher", "strategist"], "coder", "qa_reviewer"];
const running = { asks: [] as Ask[], merging: false, phase: "running" as const };
const keys = (beats: { key: string }[]) => beats.map(({ key }) => key);

describe("stepsOf", () => {
  it("lists planned agents before they start", () => {
    const steps = stepsOf([node("orchestrator", "completed"), node("strategist", "running")], PLAN);
    expect(steps.map((step) => step.map(({ id, status }) => [id, status]))).toEqual([
      [["web_researcher", "idle"], ["strategist", "running"]],
      [["coder", "idle"]],
      [["qa_reviewer", "idle"]],
    ]);
  });

  it("gives a second call to an agent its own node", () => {
    const steps = stepsOf([node("coder", "completed"), node("coder__1", "running")], ["coder", "coder"]);
    expect(steps.flat().map(({ id, status }) => [id, status])).toEqual([["coder", "completed"], ["coder__1", "running"]]);
  });

  it("skips the nodes of an earlier run when one agent is refined", () => {
    const timeline = [node("strategist", "completed"), node("coder", "completed"), node("coder__1", "running")];
    const steps = stepsOf(timeline, ["coder"], new Set(["strategist", "coder"]));
    expect(steps.flat().map(({ id, status }) => [id, status])).toEqual([["coder__1", "running"]]);
  });

  it("falls back to each node's depth without a plan", () => {
    const steps = stepsOf([node("coder", "completed", { depth: 2 }), node("strategist", "completed", { depth: 1 })], []);
    expect(steps.map((step) => step.map(({ id }) => id))).toEqual([["strategist"], ["coder"]]);
  });
});

describe("buildStory", () => {
  it("only ever adds beats while a run goes on", () => {
    const told: string[][] = [];
    const tell = (timeline: AgentTimelineNode[], plan: ExecutionPlan, more = {}) =>
      told.push(keys(buildStory({ ...running, steps: stepsOf(timeline, plan), ...more })));
    tell([node("orchestrator", "running")], []);
    tell([node("orchestrator", "completed")], PLAN);
    tell([node("web_researcher", "running"), node("strategist", "running")], PLAN);
    tell([node("web_researcher", "completed"), node("strategist", "completed"), node("coder", "running")], PLAN);
    tell([node("web_researcher", "completed"), node("strategist", "completed"), node("coder", "completed"), node("qa_reviewer", "completed")], PLAN, { merging: true });
    tell([node("web_researcher", "completed"), node("strategist", "completed"), node("coder", "completed"), node("qa_reviewer", "completed")], PLAN, { merging: true, phase: "completed" });
    for (let i = 1; i < told.length; i++) expect(told[i].slice(0, told[i - 1].length)).toEqual(told[i - 1]);
    expect(told[told.length - 1]).toEqual(["plan", "step-0-0", "step-1-0", "step-2-0", "merge", "end"]);
  });

  it("asks before a gated step and drops the step when it is denied", () => {
    const steps = stepsOf([waiting("coder")], ["coder", "qa_reviewer"]);
    let asks = trackAsks([], steps, []);
    expect(asks).toMatchObject([{ step: 0, ids: ["coder"], during: false }]);
    expect(keys(buildStory({ ...running, steps, asks }))).toEqual(["plan", "ask-0-0"]);

    asks = answerAsk(asks, "deny");
    expect(trackAsks(asks, steps, steps)).toBe(asks); // still pending on the server: not a second question
    const after = stepsOf([node("coder", "skipped"), node("qa_reviewer", "running")], ["coder", "qa_reviewer"]);
    asks = trackAsks(asks, after, steps);
    const beats = buildStory({ ...running, steps: after, asks });
    expect(keys(beats)).toEqual(["plan", "ask-0-0", "step-1-0"]);
    expect(beats[1].decision).toBe("deny");
  });

  it("splits a step that asks for a tool while it works", () => {
    const plan = ["coder"];
    const work = stepsOf([node("coder", "running")], plan);
    const paused = stepsOf([waiting("coder", { tool: { tool: "files__write" } })], plan);
    let asks = trackAsks([], paused, work);
    expect(asks).toMatchObject([{ during: true, tool: { tool: "files__write" } }]);
    asks = trackAsks(answerAsk(asks, "approve"), work, paused);
    const beats = buildStory({ ...running, steps: work, asks });
    expect(keys(beats)).toEqual(["plan", "step-0-0", "ask-0-0", "step-0-1"]);
    asks = trackAsks(asks, paused, work);
    expect(keys(buildStory({ ...running, steps: paused, asks }))).toEqual(["plan", "step-0-0", "ask-0-0", "step-0-1", "ask-0-1"]);
  });

  it("asks again when an agent wants the next tool right after an answer", () => {
    const plan = ["coder"];
    const first = stepsOf([waiting("coder", { asked: 1 })], plan);
    let asks = answerAsk(trackAsks([], first, []), "approve");
    expect(trackAsks(asks, first, first)).toBe(asks);
    const second = stepsOf([waiting("coder", { asked: 2 })], plan);
    asks = trackAsks(asks, second, first);
    expect(asks).toMatchObject([{ decision: "approve", cleared: true }, { asked: 2 }]);
    expect(keys(buildStory({ ...running, steps: second, asks }))).toEqual(["plan", "ask-0-0", "ask-0-1"]);
  });

  it("leaves an agent you denied out of its step's word", () => {
    const steps = stepsOf([node("coder", "skipped"), node("strategist", "running")], [["coder", "strategist"]]);
    const asks: Ask[] = [{ step: 0, ids: ["coder"], during: false, decision: "deny", cleared: true, asked: 1 }];
    const last = buildStory({ ...running, steps, asks }).pop();
    expect(last).toMatchObject({ kind: "step", ids: ["strategist"], word: "Strategy" });
  });

  it("goes straight from an open question to the end when the run is stopped", () => {
    const asking = stepsOf([node("coder", "pending", { owner: "Reviewer", gated: true, asked: 1 })], ["coder"]);
    const stopped = stepsOf([node("coder", "cancelled")], ["coder"]);
    const asks = trackAsks(trackAsks([], asking, []), stopped, asking);
    expect(asks[0]).toMatchObject({ cleared: true, decision: undefined });
    expect(keys(buildStory({ ...running, steps: stopped, asks, phase: "cancelled" }))).toEqual(["plan", "ask-0-0", "end"]);
  });

  it("tells a saved run whole", () => {
    const steps = stepsOf([node("coder", "completed")], ["coder"]);
    expect(keys(buildStory({ steps, asks: [], merging: true, phase: "completed" }))).toEqual(["plan", "step-0-0", "merge", "end"]);
  });

  it("ends a stopped or failed run where it was", () => {
    const steps = stepsOf([node("coder", "cancelled")], PLAN);
    const beats = buildStory({ ...running, steps: stepsOf([node("web_researcher", "error")], PLAN), phase: "error" });
    expect(beats[beats.length - 1]).toMatchObject({ word: "Failed", outcome: "error" });
    expect(buildStory({ ...running, steps, phase: "cancelled" }).pop()).toMatchObject({ word: "Stopped", outcome: "cancelled" });
  });
});

describe("words", () => {
  it("names one, two or many agents at once", () => {
    expect(stepWord(["coder__1"])).toBe("Build");
    expect(stepWord(["web_researcher", "strategist"])).toBe("Research + Strategy");
    expect(stepWord(["web_researcher", "strategist", "coder"])).toBe("3 at once");
    expect(namesOf(["coder", "strategist", "data_analyst"])).toBe("Coder, Strategist and Data Analyst");
  });

  it("shows what the plan still holds", () => {
    const steps = stepsOf([node("web_researcher", "running")], PLAN);
    expect(upcomingWords(buildStory({ ...running, steps }), steps)).toEqual(["Build", "Review", "Merge", "Done"]);
  });
});

it("shows every tool in a batch when permission requests arrive separately", () => {
  const plan = [["coder", "strategist"]];
  const first = waiting("coder", { asked: 1, tool: { tool: "a", arguments: { page: 1 } } });
  const second = waiting("strategist", { asked: 1, tool: { tool: "b", arguments: { page: 2 } } });
  const partial = stepsOf([first], plan);
  const all = stepsOf([first, second], plan);
  const asks = trackAsks(trackAsks([], partial, []), all, partial);
  expect(asks).toHaveLength(1);
  const beat = buildStory({ ...running, steps: all, asks })[1];
  expect(beat.tools).toEqual([{ agent: "coder", request: first.tool }, { agent: "strategist", request: second.tool }]);
});

it("reopens the right tool after reconnect even when the local counter restarts", () => {
  const step = (tool: string) => stepsOf([waiting("coder", { asked: 1, tool: { tool } })], ["coder"]);
  const first = step("notes__write");
  const approved = answerAsk(trackAsks([], first, [], "first"), "approve");
  const second = step("calendar__create");
  const asks = trackAsks(approved, second, first, "second");
  expect(asks).toHaveLength(2);
  expect(asks[1].decision).toBeUndefined();
  expect(asks[1].tool?.tool).toBe("calendar__create");
});
