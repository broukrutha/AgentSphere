import { describe, expect, it } from "vitest";
import { DEFAULT_PROVIDER, PROVIDERS, buildModel, getProvider, parseModel } from "@/lib/providers";

describe("providers", () => {
  it("offers Groq only, matching the backend", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["groq"]);
    expect(DEFAULT_PROVIDER).toBe("groq");
    expect(getProvider("groq").keyEnv).toBe("GROQ_API_KEY");
  });

  it("includes both backend default models", () => {
    expect(getProvider("groq").models).toEqual(
      expect.arrayContaining(["openai/gpt-oss-20b", "openai/gpt-oss-120b"])
    );
  });

  it.each([
    ["groq:openai/gpt-oss-20b", { provider: "groq", model: "openai/gpt-oss-20b" }],
    ["  GROQ: llama-3.3-70b-versatile ", { provider: "groq", model: "llama-3.3-70b-versatile" }],
    ["openai/gpt-oss-120b", { provider: "groq", model: "openai/gpt-oss-120b" }],
    ["gemini:gemini-pro", { provider: "groq", model: "gemini:gemini-pro" }],
    ["", { provider: "groq", model: "" }],
  ])("parseModel(%j)", (input, expected) => {
    expect(parseModel(input)).toEqual(expected);
  });

  it("round-trips through buildModel", () => {
    const value = buildModel("groq", " qwen/qwen3-32b ");
    expect(value).toBe("groq:qwen/qwen3-32b");
    expect(parseModel(value)).toEqual({ provider: "groq", model: "qwen/qwen3-32b" });
  });

  it("falls back to the first provider for unknown ids", () => {
    expect(getProvider("anthropic").id).toBe("groq");
  });
});
