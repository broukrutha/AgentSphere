import { describe, expect, it } from "vitest";
import {
  activeStep,
  emptyNode,
  formatDuration,
  initialLiveRun,
  linkCitations,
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
      { type: "RUN_STATUS", status: "running", started_at: 9, ts: 11 },
    ]);
    expect(state.phase).toBe("running");
    expect(state.startedAt).toBe(9);
    expect(Object.keys(state.nodes)).toEqual(["orchestrator"]);
    expect(state.nodes.orchestrator.startedAt).toBe(10);
  });

  it("a resumed run keeps what it had", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "strategist", status: "completed", model: "groq:x", ts: 5 },
      { type: "RUN_STATUS", status: "paused", elapsed_ms: 400 },
      { type: "RUN_STATUS", status: "running", resume: true, ts: 20 },
    ]);
    expect(state.phase).toBe("running");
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

  it("drops stale open nodes from a previous run when a fresh run starts", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 100 },
      { type: "RUN_STATUS", status: "error", ts: 200 },
      { type: "NODE_UPDATE", node: "stale_open", status: "running", ts: 250 },
      { type: "NODE_UPDATE", node: "orchestrator", status: "running", ts: 990 },
      { type: "RUN_STATUS", status: "running", started_at: 1000, ts: 1001 },
    ]);
    expect(Object.keys(state.nodes)).toEqual(["orchestrator"]);
    expect(state.nodes.orchestrator.startedAt).toBe(990);
  });

  it("closes open nodes and running searches on terminal RUN_STATUS", () => {
    const state = play([
      { type: "RUN_STATUS", status: "running", ts: 1 },
      { type: "NODE_UPDATE", node: "web_researcher", status: "running", ts: 10 },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "q", status: "running" },
      { type: "RUN_STATUS", status: "cancelled", ts: 500 },
    ]);
    expect(state.phase).toBe("cancelled");
    expect(state.nodes.web_researcher.endedAt).toBe(500);
    expect(state.nodes.web_researcher.activity).toBe("Stopped");
    expect(state.nodes.web_researcher.searches[0].status).toBe("error");
  });

  it("ignores invalid RUN_STATUS status values", () => {
    expect(liveReducer(initialLiveRun, { type: "RUN_STATUS", status: "bogus" })).toBe(initialLiveRun);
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

  it("does not split UTF-16 surrogate pairs when truncating at MAX_LIVE_CHARS", () => {
    const pad = "a".repeat(199_999);
    const state = play([
      { type: "NODE_STREAM", node: "coder", delta: pad },
      { type: "NODE_STREAM", node: "coder", delta: "😀" }, // 2 UTF-16 code units -> total 200_001
    ]);
    const first = state.nodes.coder.text.charCodeAt(0);
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    expect(state.nodes.coder.text.length).toBeLessThanOrEqual(200_000);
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

  it("preserves partial streamed text on error and cancelled", () => {
    const errState = play([
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 1 },
      { type: "NODE_STREAM", node: "coder", delta: "partial output" },
      { type: "NODE_UPDATE", node: "coder", status: "error", ts: 10 },
    ]);
    expect(errState.nodes.coder.text).toBe("partial output");

    const cancelState = play([
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 1 },
      { type: "NODE_STREAM", node: "coder", delta: "partial draft" },
      { type: "NODE_UPDATE", node: "coder", status: "cancelled", ts: 10 },
    ]);
    expect(cancelState.nodes.coder.text).toBe("partial draft");
  });

  it("resets transient state when a finished node starts running again", () => {
    const state = play([
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 1 },
      { type: "NODE_ACTIVITY", node: "coder", phase: "retry", label: "Retrying" },
      { type: "NODE_ACTIVITY", node: "coder", phase: "search", query: "old", status: "done", found: 5 },
      { type: "NODE_ACTIVITY", node: "coder", phase: "sources", sources: [{ id: 1, url: "https://old.dev" }] },
      { type: "NODE_UPDATE", node: "coder", status: "completed", ts: 10, tokens: 99, latency_ms: 9 },
      { type: "NODE_UPDATE", node: "coder", status: "running", ts: 20 },
    ]);
    expect(state.nodes.coder).toEqual({
      ...emptyNode(),
      startedAt: 20,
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

  it("preserves search phase on retry/fallback/notice and preserves found count on search upsert", () => {
    const state = play([
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "q1", status: "done", found: 7 },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "q1", status: "done" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "retry", label: "Retrying" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "notice", label: "Slow network" },
    ]);
    expect(state.nodes.web_researcher.phase).toBe("search");
    expect(state.nodes.web_researcher.searches[0].found).toBe(7);
  });

  it("follows searches from plan to sources and rejects unsafe URLs", () => {
    const state = play([
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "plan", label: "Planned 2 searches", queries: ["a", "b", 3] },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "a", status: "running", label: "Searching: a" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "b", status: "running" },
      { type: "NODE_ACTIVITY", node: "web_researcher", phase: "search", query: "a", status: "done", found: 3 },
      {
        type: "NODE_ACTIVITY", node: "web_researcher", phase: "sources",
        sources: [
          { id: 1, title: "Docs", url: "https://docs.dev/a", domain: "docs.dev" },
          { id: 2, url: "javascript:alert(1)" },
          { id: 3, url: "data:text/html,<script>" },
          { id: 4, url: "vbscript:msgbox(1)" },
          { id: 5, url: "https://bad.dev/a b" },
        ],
      },
    ]);
    const n = state.nodes.web_researcher;
    expect(n.plannedQueries).toEqual(["a", "b"]);
    expect(n.searches).toEqual([
      { query: "a", status: "done", found: 3 },
      { query: "b", status: "running", found: undefined },
    ]);
    expect(n.sources).toEqual([{ id: 1, title: "Docs", url: "https://docs.dev/a", domain: "docs.dev" }]);
    expect(n.activity).toBe("Searching: a"); // a sources note does not replace the label
  });
});

describe("liveReducer: rehydrate", () => {
  it("seeds finished nodes from the checkpoint and sets paused when approvals are pending", () => {
    const idle = liveReducer(initialLiveRun, {
      type: "REHYDRATE_STATE",
      timeline: [
        { id: "coder", model: "gemini:gemini-flash-latest", latency_ms: 1200, sources: [] },
        { id: "web_researcher", sources: [{ id: 1, title: "A", url: "https://a.com", domain: "a.com" }] },
        null,
        { label: "no id" },
      ],
    });
    expect(idle.phase).toBe("idle");
    expect(idle.nodes.coder).toMatchObject({ model: "gemini:gemini-flash-latest", latencyMs: 1200 });
    expect(idle.nodes.web_researcher.sources).toHaveLength(1);

    const paused = liveReducer(initialLiveRun, {
      type: "REHYDRATE_STATE",
      pending_approval_nodes: ["coder"],
      timeline: [{ id: "coder" }],
    });
    expect(paused.phase).toBe("paused");
  });
});

describe("helpers", () => {
  it.each([
    [undefined, "—"],
    [-1, "—"],
    [850, "850ms"],
    [999.6, "1.0s"],
    [1500, "1.5s"],
    [9960, "10s"],
    [12_400, "12s"],
    [59_600, "1:00"],
    [65_000, "1:05"],
    [600_000, "10:00"],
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

  it("links citations safely outside fenced, streaming unclosed, tilde, and multi-backtick inline code", () => {
    const sources = [
      { id: 1, title: 'The "Docs" \\ v1\nline2', url: "https://docs.dev/a(1)?x=<y>", domain: "docs.dev" },
      { id: 2, title: "Bad", url: "javascript:alert(1)", domain: "" },
    ];
    const md = [
      "Fast [1]. Bad [2]. Unknown [7]. Link [1](https://x).",
      "Inline `a[1]` and ``b`[1]`c``.",
      "~~~~",
      "```",
      "nested [1]",
      "```",
      "~~~~",
      "~~~js",
      "tilde [1]",
      "~~~",
      "```ts",
      "streaming unclosed [1]",
    ].join("\n");

    expect(linkCitations(md, sources)).toBe(
      [
        'Fast [[1]](<https://docs.dev/a%281%29?x=%3Cy%3E> "The \\"Docs\\" \\\\ v1 line2"). Bad [2]. Unknown [7]. Link [1](https://x).',
        "Inline `a[1]` and ``b`[1]`c``.",
        "~~~~",
        "```",
        "nested [1]",
        "```",
        "~~~~",
        "~~~js",
        "tilde [1]",
        "~~~",
        "```ts",
        "streaming unclosed [1]",
      ].join("\n")
    );
    expect(linkCitations("x [1]", [])).toBe("x [1]");
  });

  it("counts run progress across parallel steps, repeated agents, and modifier re-planning", () => {
    const plan = [["web_researcher", "coder"], "qa_reviewer"];
    expect(runProgress(plan, {})).toEqual({ done: 1, total: 5 });
    expect(runProgress(plan, { orchestrator: "completed", coder: "completed", web_researcher: "running" }))
      .toEqual({ done: 2, total: 5 });
    expect(runProgress(plan, {
      orchestrator: "completed", coder: "completed", web_researcher: "error", qa_reviewer: "completed", merger: "completed",
    })).toEqual({ done: 5, total: 5 });
    expect(runProgress([], {})).toEqual({ done: 0, total: 2 });

    // Repeated agent must not double-count the first completion.
    expect(runProgress(["coder", "coder"], { orchestrator: "completed", coder: "completed" }))
      .toEqual({ done: 2, total: 4 });
    expect(runProgress(["coder", "coder"], { orchestrator: "completed", coder: "completed", coder__1: "completed" }))
      .toEqual({ done: 3, total: 4 });

    // Stale completed nodes during modifier planning must report 0 done.
    expect(runProgress(["coder"], { orchestrator: "pending", coder: "completed", merger: "completed" }))
      .toEqual({ done: 0, total: 3 });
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
