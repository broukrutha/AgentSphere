import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  buildModel,
  getProvider,
  isUnsupportedProviderPrefix,
  parseModel,
  validateModel,
} from "@/lib/providers";

describe("providers", () => {
  it("offers Groq and Gemini, matching the backend", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["groq", "gemini"]);
    expect(DEFAULT_PROVIDER).toBe("groq");
    expect(getProvider("groq").keyEnv).toBe("GROQ_API_KEY");
    expect(getProvider("gemini").keyEnv).toBe("GEMINI_API_KEY");
  });

  it("suggests the backend's tier defaults and no OpenAI models", () => {
    expect(getProvider("groq").models).toEqual(
      expect.arrayContaining(["llama-3.3-70b-versatile", "llama-3.1-8b-instant"])
    );
    expect(getProvider("gemini").models).toEqual(
      expect.arrayContaining(["gemini-flash-latest", "gemini-flash-lite-latest"])
    );
    const all = PROVIDERS.flatMap((p) => p.models);
    expect(all.some((m) => /openai|gpt/i.test(m))).toBe(false);
  });

  it.each([
    ["groq:llama-3.3-70b-versatile", { provider: "groq", model: "llama-3.3-70b-versatile" }],
    ["  GROQ: llama-3.1-8b-instant ", { provider: "groq", model: "llama-3.1-8b-instant" }],
    ["groq:", { provider: "groq", model: "" }],
    ["gemini:", { provider: "gemini", model: "" }],
    ["gemini:gemini-2.5-pro", { provider: "gemini", model: "gemini-2.5-pro" }],
    ["google:gemini-2.5-flash", { provider: "gemini", model: "gemini-2.5-flash" }],
    ["gemini:models/gemini-flash-latest", { provider: "gemini", model: "gemini-flash-latest" }],
    ["gemini:MODELS/gemini-2.5-pro", { provider: "gemini", model: "gemini-2.5-pro" }],
    ["MODELS/gemini-2.5-pro", { provider: "gemini", model: "gemini-2.5-pro" }],
    ["models/gemini-2.0-flash", { provider: "gemini", model: "gemini-2.0-flash" }],
    ["learnlm-2.0-flash", { provider: "gemini", model: "learnlm-2.0-flash" }],
    ["gemini-flash-lite-latest", { provider: "gemini", model: "gemini-flash-lite-latest" }],
    ["openai:gpt-4o", { provider: "openai", model: "gpt-4o" }],
    ["qwen/qwen3-32b", { provider: "groq", model: "qwen/qwen3-32b" }],
    ["", { provider: "groq", model: "" }],
  ])("parseModel(%j)", (input, expected) => {
    expect(parseModel(input)).toEqual(expected);
  });

  it("detects unsupported provider prefixes and validates models", () => {
    expect(isUnsupportedProviderPrefix("openai:gpt-4o")).toBe(true);
    expect(isUnsupportedProviderPrefix("groq:llama-3.3-70b-versatile")).toBe(false);
    expect(isUnsupportedProviderPrefix("google:gemini-2.5-flash")).toBe(false);
    expect(isUnsupportedProviderPrefix("groq:")).toBe(false);
    expect(validateModel("openai:gpt-4o")).toMatch(/unsupported provider/i);
    expect(validateModel("gemini:")).toMatch(/required/i);
    expect(validateModel("gemini:gemini-2.5-pro")).toBeNull();
  });

  it("round-trips through buildModel and strips duplicate leading provider prefixes", () => {
    const value = buildModel("gemini", " gemini-2.5-pro ");
    expect(value).toBe("gemini:gemini-2.5-pro");
    expect(parseModel(value)).toEqual({ provider: "gemini", model: "gemini-2.5-pro" });
    expect(buildModel("groq", "groq:llama-3.3-70b-versatile")).toBe("groq:llama-3.3-70b-versatile");
    expect(buildModel("gemini", "google:models/gemini-2.5-pro")).toBe("gemini:gemini-2.5-pro");
    expect(buildModel("gemini", "gemini:MODELS/gemini-2.5-flash")).toBe("gemini:gemini-2.5-flash");
  });

  it("falls back to the first provider for unknown ids", () => {
    expect(getProvider("anthropic").id).toBe("groq");
  });
});
