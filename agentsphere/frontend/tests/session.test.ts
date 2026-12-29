import { describe, expect, it } from "vitest";
import { emptySession, sessionReducer, waitingFor, type Session, type SessionAction } from "@/lib/session";
import { stepsOf } from "@/lib/story";

const play = (actions: SessionAction[], from: Session = emptySession) => actions.reduce(sessionReducer, from);
const say = (node: string, status: string, more: Record<string, unknown> = {}) => ({ type: "NODE_UPDATE", node, status, ...more });
const run = (status: string, more: Record<string, unknown> = {}) => ({ type: "RUN_STATUS", status, ...more });
const ids = (state: Session) => state.timeline.map(({ id, status }) => `${id} ${status}`);

const PLAN = [["web_researcher", "coder"], "qa_reviewer"];
const start = (prompt = "Build it") => [say("orchestrator", "running", { prompt }), run("running", { elapsed_ms: 0 })];
const planned = (plan: unknown = PLAN) => say("orchestrator", "completed", { execution_plan: plan, agent_tasks: { coder: "Write app.py" } });

/** A whole run, as the server reports it. */
const WHOLE: SessionAction[] = [
  ...start(),
  planned(),
  say("web_researcher", "running", { depth: 1 }),
  say("coder", "running", { depth: 1 }),
  say("coder", "completed", { artifact: "code" }),
  say("web_researcher", "completed", { artifact: "findings" }),
  say("qa_reviewer", "running", { depth: 2 }),
  say("qa_reviewer", "completed", { artifact: "review" }),
  say("merger", "running", { depth: 3 }),
  say("merger", "completed", { artifact: "### app.py", tokens: 12, latency_ms: 900 }),
  run("completed", { elapsed_ms: 900, tokens: 12 }),
];

describe("a run started here", () => {
  it("shows the plan step at once, then follows the server", () => {
    const sent = play([{ type: "SEND", prompt: "Build it", mode: "creator" }]);
    expect(sent).toMatchObject({ isRunning: true, prompt: "Build it", live: { phase: "running" } });
    expect(ids(sent)).toEqual(["orchestrator running"]);

    const done = play(WHOLE, sent);
    expect(done).toMatchObject({ isRunning: false, isFinalReady: true, artifact: "### app.py", tokens: 12, latencyMs: 900 });
    expect(done.results.map(({ id, output }) => [id, output])).toEqual([["coder", "code"], ["web_researcher", "findings"], ["qa_reviewer", "review"]]);
    expect(done.tasks.coder).toBe("Write app.py");
    expect(done.live.phase).toBe("completed");
  });

  it("keeps the text of an agent's second call apart from its first", () => {
    const state = play([
      ...start(),
      planned(["coder", "coder"]),
      say("coder", "running"),
      say("coder", "completed", { artifact: "one", model: "groq:a" }),
      say("coder", "running"),
      { type: "NODE_STREAM", node: "coder", delta: "two so far" },
    ]);
    expect(state.live.nodes.coder).toMatchObject({ text: "", model: "groq:a" });
    expect(state.live.nodes.coder__1.text).toBe("two so far");
    const done = play([say("coder", "completed", { artifact: "two" })], state);
    expect(done.results.map(({ id, label }) => [id, label])).toEqual([["coder", "Coder"], ["coder__1", "Coder (2)"]]);
  });

  it("goes on in the failed step when it is tried again", () => {
    const failed = play([...start(), planned(["coder"]), say("coder", "running"), say("coder", "error"), run("error", { node: "coder", message: "over capacity" })]);
    expect(failed).toMatchObject({ isRunning: false, live: { phase: "error", failedNode: "coder", message: "over capacity" } });
    const again = play([say("coder", "running"), run("running", { resume: true })], failed);
    expect(ids(again)).toEqual(["orchestrator completed", "coder running"]);
    expect(again.live).toMatchObject({ phase: "running", failedNode: undefined });
  });

  it("knows which agents wait for an answer", () => {
    const state = play([
      ...start(),
      planned(),
      say("coder", "pending", { gated: true, owner: "Reviewer" }),
      say("web_researcher", "pending", { gated: false }),
      run("paused", { elapsed_ms: 100 }),
    ]);
    expect(waitingFor(state.timeline)).toEqual(["coder"]);
    expect(state.isRunning).toBe(true);
  });
});

describe("refining one agent", () => {
  const before = play(WHOLE);

  it("keeps the earlier steps and results, and does not count them as this run's", () => {
    const state = play(
      [{ type: "SEND", prompt: "Shorter", mode: "modifier" }, ...start("Shorter"), planned(["coder"]), say("coder", "running")],
      before
    );
    expect(state.drafts).toEqual(["### app.py"]);
    expect(state.results).toHaveLength(3);
    expect(stepsOf(state.timeline, state.plan, state.earlier)[0][0]).toMatchObject({ id: "coder__1", status: "running" });
  });

  it("still shows its step after a reconnect, when only this run is known", () => {
    const refining = play([{ type: "SEND", prompt: "Shorter", mode: "modifier" }, ...start("Shorter")], before);
    const state = play(
      [{ type: "REHYDRATE_STATE", status: "running", timeline: [], values: {}, events: [...start("Shorter"), planned(["coder"]), say("coder", "running")] }],
      refining
    );
    expect(stepsOf(state.timeline, state.plan, state.earlier)[0][0]).toMatchObject({ id: "coder", status: "running" });
  });
});

describe("opening a run that is already there", () => {
  it("ends up with the same as a tab that saw all of it", () => {
    for (let seen = 2; seen < WHOLE.length; seen++) {
      const missed = WHOLE.slice(0, seen);
      const joined = play([{ type: "REHYDRATE_STATE", status: "running", timeline: [], values: {}, elapsed_ms: 40, events: missed }, ...WHOLE.slice(seen)]);
      const present = play(WHOLE);
      expect({ ...joined, live: null }).toEqual({ ...present, live: null });
      expect(Object.keys(joined.live.nodes)).toEqual(Object.keys(present.live.nodes));
    }
  });

  it("replaces what a tab had before it lost the connection, instead of adding to it", () => {
    const before = play(WHOLE.slice(0, 7));
    const lost = play([{ type: "DISCONNECTED" }], before);
    expect(lost.isRunning).toBe(false);
    const back = play([{ type: "REHYDRATE_STATE", status: "running", timeline: [], values: {}, events: WHOLE.slice(0, 7) }], lost);
    expect(back.results.map(({ label }) => label)).toEqual(["Coder", "Web Researcher"]);
    expect(back.isRunning).toBe(true);
  });

  it("follows a run started in another tab", () => {
    const state = play([...start("From the other tab")], play(WHOLE));
    expect(ids(state)).toEqual(["orchestrator running"]);
    expect(state).toMatchObject({ prompt: "From the other tab", isRunning: true, artifact: "", results: [] });
  });

  it("names saved outputs like the timeline does and leaves out what was denied", () => {
    const state = play([
      {
        type: "REHYDRATE_STATE",
        status: "completed",
        prompt: "Twice",
        timeline: [
          { id: "orchestrator", status: "completed", depth: 0 },
          { id: "coder", status: "skipped", depth: 1 },
          { id: "strategist", status: "completed", depth: 2 },
          { id: "coder__1", status: "completed", depth: 3 },
          { id: "merger", status: "completed", depth: 4 },
        ],
        values: {
          execution_plan: ["coder", "strategist", "coder"],
          specialist_name: ["coder", "strategist", "coder"],
          specialist_output: ["[Skipped — denied by reviewer before execution]", "", "code"],
          final_artifact: "done",
          tokens: 5,
        },
      },
    ]);
    // An empty output stays empty: it is not filled with another agent's.
    expect(state.results.map(({ id, output }) => [id, output])).toEqual([["coder__1", "code"]]);
    expect(state).toMatchObject({ isFinalReady: true, isRunning: false, prompt: "Twice", live: { phase: "completed" } });
  });

  it("reopens a failed run as failed, and a paused one with its question", () => {
    const failed = play([
      { type: "REHYDRATE_STATE", status: "error", failed_node: "coder", message: "over capacity", timeline: [{ id: "coder", status: "error" }], values: {} },
    ]);
    expect(failed).toMatchObject({ isRunning: false, live: { phase: "error", failedNode: "coder", message: "over capacity" } });
    const paused = play([
      { type: "REHYDRATE_STATE", status: "paused", timeline: [{ id: "coder", status: "pending", gated: true, owner: "Reviewer" }], values: {} },
    ]);
    expect(paused.isRunning).toBe(true);
    expect(waitingFor(paused.timeline)).toEqual(["coder"]);
  });

  it("copes with an empty or odd answer", () => {
    expect(play([{ type: "REHYDRATE_STATE" }])).toMatchObject({ timeline: [], isRunning: false, artifact: "" });
    expect(play([{ type: "REHYDRATE_STATE", timeline: [null, { label: "no id" }], values: null }]).timeline).toEqual([]);
    expect(play([{ type: "SOMETHING_NEW" }])).toBe(emptySession);
  });
});

it("tracks the approval id only for the current pause, including after reconnect", () => {
  const state = play([run("paused", { approval_id: "first" })]);
  expect(state.approvalId).toBe("first");
  const back = play([{ type: "REHYDRATE_STATE", status: "paused", approval_id: "second" }], state);
  expect(back.approvalId).toBe("second");
  expect(play([run("running", { resume: true })], back).approvalId).toBeUndefined();
});
