import { describe, expect, it } from "vitest";
import {
  buildModel,
  getProvider,
  isSupportedModel,
  normalizeModel,
  parseModel,
  PROVIDERS,
} from "@/lib/providers";

describe("providers", () => {
  it("offers only Groq, matching the backend", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["groq"]);
    expect(getProvider("openai").id).toBe("groq");
    expect(getProvider("groq").keyEnv).toBe("GROQ_API_KEY");
  });

  it("every suggested model is accepted by the backend rules", () => {
    for (const model of PROVIDERS[0].models) {
      expect(isSupportedModel(model)).toBe(true);
      expect(isSupportedModel(buildModel("groq", model))).toBe(true);
    }
  });

  it.each([
    ["groq:openai/gpt-oss-120b", "groq:openai/gpt-oss-120b"],
    ["GROQ: llama-3.3-70b-versatile ", "groq:llama-3.3-70b-versatile"],
    ["llama-3.1-8b-instant", "groq:llama-3.1-8b-instant"],
    ["qwen/qwen3-32b", "groq:qwen/qwen3-32b"],
    ["openai:gpt-4o", null],
    ["gpt-4o", null],
    ["claude-sonnet", null],
    ["", null],
  ])("normalizeModel(%j) -> %j", (input, expected) => {
    expect(normalizeModel(input)).toBe(expected);
  });

  it("parses stored strings into provider + model", () => {
    expect(parseModel("groq:openai/gpt-oss-20b")).toEqual({ provider: "groq", model: "openai/gpt-oss-20b" });
    expect(parseModel("llama-3.3-70b-versatile")).toEqual({ provider: "groq", model: "llama-3.3-70b-versatile" });
    // Unsupported strings keep their text so the UI can flag them.
    expect(parseModel("openai:gpt-4o")).toEqual({ provider: "groq", model: "gpt-4o" });
  });

  it("builds trimmed model strings", () => {
    expect(buildModel("groq", "  openai/gpt-oss-20b ")).toBe("groq:openai/gpt-oss-20b");
  });
});
