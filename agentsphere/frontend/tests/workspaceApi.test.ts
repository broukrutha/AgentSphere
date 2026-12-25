import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_API_URL", "");
  vi.stubEnv("NEXT_PUBLIC_WS_URL", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("workspaceApi", () => {
  it("normalizes base URLs by stripping trailing slashes and falling back on blanks", async () => {
    const { normalizeBaseUrl } = await import("@/lib/workspaceApi");
    expect(normalizeBaseUrl("https://api.example.com///", "http://localhost:8000")).toBe(
      "https://api.example.com"
    );
    expect(normalizeBaseUrl("   ", "http://localhost:8000/")).toBe("http://localhost:8000");
    expect(normalizeBaseUrl(undefined, "ws://localhost:8000///")).toBe("ws://localhost:8000");
  });

  it("makes unique ws_ ids using randomUUID and falls back to getRandomValues", async () => {
    const { makeWorkspaceId } = await import("@/lib/workspaceApi");
    const a = makeWorkspaceId();
    expect(a).toMatch(/^ws_[0-9a-f-]{36}$/);
    expect(makeWorkspaceId()).not.toBe(a);

    const getRandomValues = vi.fn((arr: Uint8Array) => {
      arr.fill(0xab);
      return arr;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    const b = makeWorkspaceId();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(b).toMatch(/^ws_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("PUTs the name to an encoded URL", async () => {
    const { saveWorkspaceName } = await import("@/lib/workspaceApi");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    await saveWorkspaceName("ws a/b", "My app");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/workspace/ws%20a%2Fb/name");
    expect(init).toMatchObject({ method: "PUT", body: JSON.stringify({ name: "My app" }) });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("extracts FastAPI string and Pydantic array error details cleanly", async () => {
    const { extractApiError, saveWorkspaceName } = await import("@/lib/workspaceApi");

    const strRes = { ok: false, status: 400, text: async () => JSON.stringify({ detail: "Invalid name" }) } as Response;
    expect(await extractApiError(strRes, "fallback")).toBe("Invalid name");

    const pydanticRes = {
      ok: false,
      status: 422,
      text: async () =>
        JSON.stringify({
          detail: [
            { loc: ["body", "name"], msg: "String should have at least 1 character" },
            { loc: ["query", "id"], msg: "Field required" },
          ],
        }),
    } as Response;
    expect(await extractApiError(pydanticRes, "fallback")).toBe(
      "name: String should have at least 1 character; query.id: Field required"
    );

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => "Database unavailable" }));
    await expect(saveWorkspaceName("w", "n")).rejects.toThrow("Database unavailable");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "" }));
    await expect(saveWorkspaceName("w", "n")).rejects.toThrow("HTTP 500");
  });

  it("returns the stored name only when valid string, else null", async () => {
    const { fetchWorkspaceName } = await import("@/lib/workspaceApi");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ name: "Demo" }) }));
    expect(await fetchWorkspaceName("w")).toBe("Demo");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ name: 123 }) }));
    expect(await fetchWorkspaceName("w")).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    expect(await fetchWorkspaceName("w")).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ["not-an-object"] }));
    expect(await fetchWorkspaceName("w")).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => { throw new SyntaxError("bad json"); } }));
    expect(await fetchWorkspaceName("w")).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    expect(await fetchWorkspaceName("w")).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await fetchWorkspaceName("w")).toBeNull();
  });
});
