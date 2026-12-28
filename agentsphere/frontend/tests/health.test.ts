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
      s3_enabled: true,
      search: ["groq"],
    });
    expect(health).toEqual({
      providers: [
        { id: "groq", name: "Groq", configured: true, keyEnv: "GROQ_API_KEY", fast: "groq:llama-3.1-8b-instant", strong: "groq:llama-3.3-70b-versatile" },
        { id: "gemini", name: "Gemini", configured: false, keyEnv: "GEMINI_API_KEY", fast: undefined, strong: undefined },
      ],
      ready: true,
      s3Enabled: true,
      search: ["groq"],
    });
  });

  it("derives readiness when an older backend leaves it out", () => {
    expect(parseHealth({ providers: { gemini: { configured: false } } })).toEqual({
      providers: [{ id: "gemini", name: "Gemini", configured: false, keyEnv: "GEMINI_API_KEY", fast: undefined, strong: undefined }],
      ready: false,
      s3Enabled: false,
      search: [],
    });
  });

  it("rejects bodies that are not objects", () => {
    expect(parseHealth(null)).toBeNull();
    expect(parseHealth("ok")).toBeNull();
  });

  it("ignores malformed provider entries", () => {
    expect(parseHealth({ providers: { groq: null, x: 3 }, search: [1, "gemini"] })?.providers).toEqual([]);
    expect(parseHealth({ search: [1, "gemini"] })?.search).toEqual(["gemini"]);
  });
});
