import { describe, expect, it } from "vitest";
import { authHeaders, errorText, normalizeApiBase, normalizeWsBase, wsProtocols } from "@/lib/api";

describe("URL normalisation", () => {
  it("defaults and trims the API base", () => {
    expect(normalizeApiBase(undefined)).toBe("http://localhost:8000");
    expect(normalizeApiBase(" https://api.example.com/ ")).toBe("https://api.example.com");
  });

  it("derives the WebSocket base from the API base", () => {
    expect(normalizeWsBase("", "http://localhost:8000")).toBe("ws://localhost:8000");
    expect(normalizeWsBase(undefined, "https://api.example.com")).toBe("wss://api.example.com");
  });

  it("accepts a WS base with or without /ws", () => {
    expect(normalizeWsBase("ws://h:8000/ws", "x")).toBe("ws://h:8000");
    expect(normalizeWsBase("ws://h:8000/ws/", "x")).toBe("ws://h:8000");
    expect(normalizeWsBase("wss://h", "x")).toBe("wss://h");
  });
});

describe("auth helpers", () => {
  it("sends the key as a bearer header and a subprotocol", () => {
    expect(authHeaders("k1")).toEqual({ Authorization: "Bearer k1" });
    expect(authHeaders(null)).toEqual({});
    expect(wsProtocols("k1")).toEqual(["agentsphere", "bearer.k1"]);
    expect(wsProtocols(null)).toEqual(["agentsphere"]);
  });
});

describe("errorText", () => {
  it("reads FastAPI detail strings", async () => {
    const response = new Response(JSON.stringify({ detail: "Agent not found." }), { status: 404 });
    expect(await errorText(response)).toBe("Agent not found.");
  });

  it("joins validation error messages", async () => {
    const body = { detail: [{ loc: ["body", "name"], msg: "String should match pattern" }, { msg: "too long" }] };
    expect(await errorText(new Response(JSON.stringify(body), { status: 422 }))).toBe(
      "String should match pattern; too long"
    );
  });

  it("falls back to text, then to the status", async () => {
    expect(await errorText(new Response("plain failure", { status: 500 }))).toBe("plain failure");
    expect(await errorText(new Response("", { status: 503 }))).toBe("Request failed (HTTP 503)");
  });
});
