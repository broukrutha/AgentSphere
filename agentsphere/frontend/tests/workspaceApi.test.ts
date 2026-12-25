import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UNTITLED,
  deleteWorkspace,
  fetchWorkspaceName,
  listWorkspaces,
  makeWorkspaceId,
  mergeRecent,
  nameFromPrompt,
  saveWorkspaceName,
  type SavedWorkspace,
} from "@/lib/workspaceApi";

afterEach(() => vi.unstubAllGlobals());

describe("workspaceApi", () => {
  it("makes unique ws_ ids", () => {
    const a = makeWorkspaceId();
    expect(a).toMatch(/^ws_[0-9a-f-]{36}$/);
    expect(makeWorkspaceId()).not.toBe(a);
  });

  it("PUTs the name to an encoded URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    await saveWorkspaceName("ws a/b", "My app");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/workspace/ws%20a%2Fb/name");
    expect(init).toMatchObject({ method: "PUT", body: JSON.stringify({ name: "My app" }) });
  });

  it("surfaces the server's error detail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => "Database unavailable" }));
    await expect(saveWorkspaceName("w", "n")).rejects.toThrow("Database unavailable");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "" }));
    await expect(saveWorkspaceName("w", "n")).rejects.toThrow("HTTP 500");
  });

  it("returns the stored name, or null on any failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ name: "Demo" }) }));
    expect(await fetchWorkspaceName("w")).toBe("Demo");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    expect(await fetchWorkspaceName("w")).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await fetchWorkspaceName("w")).toBeNull();
  });
});

describe("listWorkspaces and deleteWorkspace", () => {
  it("shows FastAPI's detail instead of raw JSON", async () => {
    const text = async () => JSON.stringify({ detail: "Workspace is running" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409, text }));
    await expect(deleteWorkspace("w")).rejects.toThrow(/^Workspace is running$/);
    await expect(listWorkspaces()).rejects.toThrow(/^Workspace is running$/);
  });

  it("reads a missing list as empty", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    expect(await listWorkspaces()).toEqual([]);
  });
});

describe("mergeRecent", () => {
  const saved = (id: string, name?: string): SavedWorkspace => ({
    thread_id: id, name, created_at: "2026-01-01T00:00:00Z", tokens: 0, completed: true,
  });

  it("lists new workspaces first, then the saved ones", () => {
    const merged = mergeRecent([{ id: "new", name: "Draft", createdAt: 1 }], [saved("a", "Alpha"), saved("b")], "new");
    expect(merged.map((ws) => [ws.id, ws.name])).toEqual([["new", "Draft"], ["a", "Alpha"], ["b", UNTITLED]]);
  });

  it("always lists the open workspace, even past the limit", () => {
    const many = Array.from({ length: 20 }, (_, i) => saved(`w${i}`));
    expect(mergeRecent([], many, "w15").map((ws) => ws.id)).toEqual(["w0", "w1", "w2", "w3", "w4", "w5", "w6", "w15"]);
    expect(mergeRecent([], many, "unsaved")[0].id).toBe("unsaved");
    expect(mergeRecent([], [], "only")).toHaveLength(1);
  });
});

describe("nameFromPrompt", () => {
  it("uses the first sentence", () => {
    expect(nameFromPrompt("Build a landing page. Research first.")).toBe("Build a landing page");
    expect(nameFromPrompt("  Fix v2.1 of\nthe app")).toBe("Fix v2.1 of");
    expect(nameFromPrompt("   ")).toBe(UNTITLED);
  });

  it("cuts long ones at a word", () => {
    const name = nameFromPrompt("Compare the top five AI note-taking apps on price, features and positioning");
    expect(name).toBe("Compare the top five AI note-taking apps on…");
    expect(name.length).toBeLessThanOrEqual(49);
  });
});
