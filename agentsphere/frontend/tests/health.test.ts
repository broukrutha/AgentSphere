import { describe, expect, it } from "vitest";
import { parseHealth } from "@/lib/health";

describe("parseHealth", () => {
  it("reads providers, readiness and search backends", () => {
    const health = parseHealth({
      providers: {
        groq: { configured: true, key_env: "GROQ_API_KEY", fast: "groq:llama-3.1-8b-instant", strong: "groq:llama-3.3-70b-versatile" },
        gemini: { configured: false, key_env: "GEMINI_API_KEY" },
      },
      llm_ready: true,
      search: ["groq"],
    });
    expect(health).toEqual({
      providers: [
        { id: "groq", name: "Groq", configured: true, keyEnv: "GROQ_API_KEY", fast: "groq:llama-3.1-8b-instant", strong: "groq:llama-3.3-70b-versatile" },
        { id: "gemini", name: "Gemini", configured: false, keyEnv: "GEMINI_API_KEY", fast: undefined, strong: undefined },
      ],
      ready: true,
      search: ["groq"],
    });
  });

  it("derives readiness when an older backend leaves it out", () => {
    expect(parseHealth({ providers: { gemini: { configured: false } } })).toEqual({
      providers: [{ id: "gemini", name: "Gemini", configured: false, keyEnv: "GEMINI_API_KEY", fast: undefined, strong: undefined }],
      ready: false,
      search: [],
    });
  });

  it("rejects bodies that are not objects", () => {
    expect(parseHealth(null)).toBeNull();
    expect(parseHealth("ok")).toBeNull();
  });

  it("ignores malformed provider entries and array payloads", () => {
    expect(parseHealth([])).toBeNull();
    expect(parseHealth({ providers: [] })).toEqual({ providers: [], ready: false, search: [] });
    expect(parseHealth({ providers: { groq: null, x: 3, arr: [] }, search: [1, "gemini"] })?.providers).toEqual([]);
    expect(parseHealth({ search: [1, "gemini"] })?.search).toEqual(["gemini"]);
  });

  it("does not leak Object.prototype properties as provider names", () => {
    const health = parseHealth({
      providers: {
        constructor: { configured: true },
        toString: { configured: false },
      },
    });
    expect(health?.providers).toEqual([
      { id: "constructor", name: "constructor", configured: true, keyEnv: "CONSTRUCTOR_API_KEY", fast: undefined, strong: undefined },
      { id: "toString", name: "toString", configured: false, keyEnv: "TOSTRING_API_KEY", fast: undefined, strong: undefined },
    ]);
  });
});
