import { describe, expect, it } from "vitest";
import {
  activeStep,
  emptyNode,
  formatDuration,
  initialLiveRun,
  linkCitations,
  sourcesIn,
  liveReducer,
  prettyActivity,
  providerOf,
  runProgress,
  shortModel,
  type LiveRun,
} from "@/lib/liveRun";

const play = (msgs: Record<string, unknown>[], start: LiveRun = initialLiveRun) =>
  msgs.reduce(liveReducer, start);

describe("liveReducer: runs", () => {
  it("starts a fresh run but keeps the orchestrator announced just before", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "old", status: "completed", ts: 1 },
      { type: "NODE_UPDATE", node: "orchestrator", status: "running", ts: 10 },
      { type: "RUN_STATUS", status: "running", elapsed_ms: 0, ts: 11 },
    ]);
    expect(state.phase).toBe("running");
    expect(state.startedAt).toBe(11);
    expect(Object.keys(state.nodes)).toEqual(["orchestrator"]);
    expect(state.nodes.orchestrator.startedAt).toBe(10);
  });

  it("a resumed run keeps what it had", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "strategist", status: "completed", model: "groq:x", ts: 5 },
      { type: "RUN_STATUS", status: "paused", elapsed_ms: 400 },
      { type: "RUN_STATUS", status: "running", resume: true, elapsed_ms: 400, ts: 2000 },
    ]);
    expect(state.phase).toBe("running");
    expect(state.startedAt).toBe(1600);          // the time it waited does not count
    expect(state.nodes.strategist.model).toBe("groq:x");
  });

  it("records how a run ended", () => {
    const done = play([
      { type: "RUN_STATUS", status: "running", ts: 1 },
      { type: "RUN_STATUS", status: "completed", elapsed_ms: 1234, tokens: 99 },
    ]);
    expect(done).toMatchObject({ phase: "completed", elapsedMs: 1234, tokens: 99 });
    const failed = liveReducer(done, { type: "RUN_STATUS", status: "error", node: "coder", message: "boom" });
    expect(failed).toMatchObject({ phase: "error", failedNode: "coder", message: "boom" });
  });

  it("'nothing is running' only matters while the UI thinks a run is live", () => {
    expect(liveReducer(initialLiveRun, { type: "RUN_STATUS", status: "idle" })).toBe(initialLiveRun);
    const running = liveReducer(initialLiveRun, { type: "RUN_STATUS", status: "running" });
    expect(liveReducer(running, { type: "RUN_STATUS", status: "idle" }).phase).toBe("idle");
  });

  it("being told that something else is running changes nothing", () => {
    const paused = play([{ type: "RUN_STATUS", status: "paused", elapsed_ms: 5 }]);
    expect(liveReducer(paused, { type: "RUN_STATUS", status: "busy", message: "Answer first." })).toBe(paused);
  });

  it("ignores messages it does not know", () => {
    expect(liveReducer(initialLiveRun, { type: "SOMETHING_NEW" })).toBe(initialLiveRun);
    expect(liveReducer(initialLiveRun, { type: "NODE_STREAM", delta: "no node" })).toBe(initialLiveRun);
  });
});

describe("liveReducer: streaming text", () => {
  it("appends deltas, follows the latest writer and clears on reset", () => {
    let state = play([
      { type: "NODE_STREAM", node: "coder", delta: "Hel" },
      { type: "NODE_STREAM", node: "coder", delta: "lo" },
      { type: "NODE_STREAM", node: "web_researcher", delta: "Searching" },
    ]);
    expect(state.nodes.coder.text).toBe("Hello");
    expect(state.focus).toBe("web_researcher");
    state = liveReducer(state, { type: "NODE_STREAM", node: "coder", reset: true });
    expect(state.nodes.coder.text).toBe("");
  });

  it("drops live text when the node finishes and keeps its result details", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 100 },
      { type: "NODE_STREAM", node: "coder", delta: "draft" },
      {
        type: "NODE_UPDATE", node: "coder", status: "completed", ts: 900, model: "gemini:gemini-flash-latest",
        tokens: 42, latency_ms: 800,
      },
    ]);
    expect(state.nodes.coder).toMatchObject({
      text: "", startedAt: 100, endedAt: 900, model: "gemini:gemini-flash-latest", tokens: 42, latencyMs: 800,
    });
  });

  it("marks stopped nodes and closes their open searches", () => {
    const state = play([
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "q", status: "running" },
      { type: "NODE_UPDATE", node: "web_researcher", status: "cancelled" },
    ]);
    expect(state.nodes.web_researcher.activity).toBe("Stopped");
    expect(state.nodes.web_researcher.searches[0].status).toBe("error");
  });
});

describe("liveReducer: activity", () => {
  it("tracks the model, retries and a fallback to the other provider", () => {
    const state = play([
      { type: "NODE_ACTIVITY", node: "strategist", phase: "model", model: "groq:llama-3.3-70b-versatile", label: "Answering with groq:llama-3.3-70b-versatile" },
      { type: "NODE_ACTIVITY", node: "strategist", phase: "retry", label: "Retrying" },
      { type: "NODE_ACTIVITY", node: "strategist", phase: "fallback", model: "gemini:gemini-flash-latest", label: "Switched" },
    ]);
    expect(state.nodes.strategist).toMatchObject({
      model: "gemini:gemini-flash-latest", fellBack: true, retries: 1, activity: "Switched",
    });
  });

  it("follows searches from plan to sources", () => {
    const state = play([
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "plan", label: "Planned 2 searches", queries: ["a", "b", 3] },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "a", status: "running", label: "Searching: a" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "b", status: "running" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "a", status: "done", found: 3 },
      {
        type: "NODE_ACTIVITY", node: "web_researcher", phase: "sources",
        sources: [{ id: 1, title: "Docs", url: "https://docs.dev/a", domain: "docs.dev" }, { id: 2, url: "javascript:alert(1)" }],
      },
    ]);
    const n = state.nodes.web_researcher;
    expect(n.plannedQueries).toEqual(["a", "b"]);
    expect(n.searches).toEqual([
      { query: "a", status: "done", found: 3 },
      { query: "b", status: "running", found: undefined },
    ]);
    expect(n.sources).toEqual([{ id: 1, title: "Docs", url: "https://docs.dev/a", domain: "docs.dev" }]);
    expect(n.activity).toBe("Searching: a");     // a sources note does not replace the label
  });
});

describe("liveReducer: rehydrate", () => {
  it("seeds finished nodes from the checkpoint", () => {
    const state = liveReducer(initialLiveRun, {
      type: "REHYDRATE_STATE",
      timeline: [
        { id: "coder", model: "gemini:gemini-flash-latest", latency_ms: 1200, sources: [] },
        { id: "web_researcher", sources: [{ id: 1, title: "A", url: "https://a.com", domain: "a.com" }] },
        null,
        { label: "no id" },
      ],
    });
    expect(state.phase).toBe("idle");
    expect(state.nodes.coder).toMatchObject({ model: "gemini:gemini-flash-latest", latencyMs: 1200 });
    expect(state.nodes.web_researcher.sources).toHaveLength(1);
  });
});

describe("helpers", () => {
  it.each([
    [undefined, "—"], [-1, "—"], [850, "850ms"], [1500, "1.5s"], [12_400, "12s"], [65_000, "1:05"], [600_000, "10:00"],
  ])("formatDuration(%s) = %s", (ms, text) => {
    expect(formatDuration(ms as number | undefined)).toBe(text);
  });

  it("reads providers and short model names", () => {
    expect(providerOf("groq:llama-3.3-70b-versatile")).toBe("groq");
    expect(providerOf("GEMINI:gemini-2.5-pro")).toBe("gemini");
    expect(providerOf("openai:gpt")).toBeUndefined();
    expect(providerOf(undefined)).toBeUndefined();
    expect(shortModel("groq:meta-llama/llama-4-scout-17b-16e-instruct")).toBe("llama-4-scout-17b-16e-instruct");
    expect(shortModel("gemini:gemini-flash-latest")).toBe("gemini-flash-latest");
    expect(shortModel(undefined)).toBe("");
  });

  it("links citations outside code and leaves the rest alone", () => {
    const sources = [{ id: 1, title: 'The "Docs"', url: "https://docs.dev/a", domain: "docs.dev" }];
    const md = "Fast [1]. Unknown [7]. Link [1](https://x). Code `a[1]` and\n```\nb[1]\n```";
    expect(linkCitations(md, sources)).toBe(
      "Fast [[1]](https://docs.dev/a \"The 'Docs'\"). Unknown [7]. Link [1](https://x). Code `a[1]` and\n```\nb[1]\n```"
    );
    expect(linkCitations("x [1]", [])).toBe("x [1]");
  });

  it("reads the sources a finished text ends with, so links survive a reload", () => {
    const text =
      "Fast [2].\n\n## Sources\n\n1. [Docs [v2]](https://docs.dev/a_(b)) (docs.dev)\n2. [Groq](https://groq.com/speed)\n\n## Next\n\n3. [Not one](https://x.dev)";
    expect(sourcesIn(text)).toEqual([
      { id: 1, title: "Docs [v2]", url: "https://docs.dev/a_(b)", domain: "docs.dev" },
      { id: 2, title: "Groq", url: "https://groq.com/speed", domain: "groq.com" },
    ]);
    expect(sourcesIn("No list, only a word: Sources")).toEqual([]);
    // Its own list wins over what another researcher found.
    const other = [{ id: 2, title: "Other", url: "https://other.dev", domain: "other.dev" }];
    for (const found of [[], other]) {
      expect(linkCitations(text, found)).toContain('Fast [[2]](https://groq.com/speed "Groq").');
    }
  });

  it("counts run progress across parallel steps", () => {
    const plan = [["web_researcher", "coder"], "qa_reviewer"];
    expect(runProgress(plan, {})).toEqual({ done: 1, total: 5 });
    expect(runProgress(plan, { orchestrator: "completed", coder: "completed", web_researcher: "running" }))
      .toEqual({ done: 2, total: 5 });
    expect(runProgress(plan, {
      orchestrator: "completed", coder: "completed", web_researcher: "error", qa_reviewer: "completed", merger: "completed",
    })).toEqual({ done: 5, total: 5 });
    // A denied step is over too: the run goes on without it.
    expect(runProgress(["coder"], { orchestrator: "completed", coder: "skipped" })).toEqual({ done: 2, total: 3 });
    expect(runProgress([], {})).toEqual({ done: 0, total: 2 });
  });
});

describe("activeStep", () => {
  const live = (focus?: string) => ({
    ...initialLiveRun,
    focus,
    nodes: { coder: { ...emptyNode(), activity: "Writing" }, web_researcher: { ...emptyNode(), activity: "Searching" } },
  });

  it("follows the step that wrote last while it runs", () => {
    expect(activeStep(live("web_researcher"), ["coder", "web_researcher"])).toEqual({
      id: "web_researcher",
      activity: "Searching",
      others: 1,
    });
  });

  it("falls back to the first running step", () => {
    expect(activeStep(live("merger"), ["coder"])).toEqual({ id: "coder", activity: "Writing", others: 0 });
  });

  it("maps repeat calls to the agent's own live state", () => {
    expect(activeStep(live("coder"), ["coder__1"]).activity).toBe("Writing");
  });

  it("is empty when nothing runs", () => {
    expect(activeStep(live(), [])).toEqual({ others: 0 });
  });
});

describe("prettyActivity", () => {
  it("shortens provider:model ids in activity text", () => {
    expect(prettyActivity("Answering with gemini:gemini-flash-latest")).toBe("Answering with gemini-flash-latest");
    expect(prettyActivity("Falling back to groq:meta-llama/llama-4-scout-17b-16e-instruct")).toBe(
      "Falling back to llama-4-scout-17b-16e-instruct"
    );
  });

  it("leaves other text and empty values alone", () => {
    expect(prettyActivity("Searching: what is new")).toBe("Searching: what is new");
    expect(prettyActivity(undefined)).toBeUndefined();
  });
});
