import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWorkspaceName, makeWorkspaceId, saveWorkspaceName } from "@/lib/workspaceApi";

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
