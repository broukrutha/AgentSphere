/**
 * Model catalogue for the Agent Registry.
 *
 * The backend talks to exactly one provider: Groq, through its
 * OpenAI-compatible API (see backend/core/common.py). Listing other providers
 * here used to let users pick models the backend silently replaced with the
 * default Groq model, so only Groq is offered. The rules below mirror the
 * backend's `_normalize()` / `is_supported_model()`.
 */
export interface ProviderInfo {
  id: string;
  label: string;
  /** Env var the backend needs; null = none required. */
  keyEnv: string | null;
  /** Suggested models. Anything else can be typed via "Custom model ID". */
  models: string[];
  note?: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "groq",
    label: "Groq",
    keyEnv: "GROQ_API_KEY",
    models: [
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "qwen/qwen3-32b",
    ],
    note: "Free tier available. Key: console.groq.com/keys",
  },
];

export const DEFAULT_PROVIDER = "groq";

/** Bare (un-prefixed) ids the backend accepts as Groq models. */
export const GROQ_ID_PREFIXES = [
  "llama-",
  "openai/gpt-oss",
  "meta-llama/llama-4",
  "qwen/qwen3",
  "moonshotai/",
  "groq/compound",
  "compound",
];

function isGroqId(modelId: string): boolean {
  const low = modelId.toLowerCase();
  return GROQ_ID_PREFIXES.some((prefix) => low.startsWith(prefix));
}

/** Same result as the backend's `_normalize()`: "groq:<id>" or null. */
export function normalizeModel(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  if (idx > 0) {
    const head = trimmed.slice(0, idx).toLowerCase();
    const rest = trimmed.slice(idx + 1).trim();
    if (head === "groq" && rest) return `groq:${rest}`;
  }
  if (trimmed && isGroqId(trimmed)) return `groq:${trimmed}`;
  return null;
}

/** True when the backend will run this model as given (no silent fallback). */
export function isSupportedModel(value: string | null | undefined): boolean {
  return normalizeModel(value) !== null;
}

/** Split a stored model string into provider + model id. Strings the
 * backend does not support keep their raw text so the UI can show them. */
export function parseModel(value: string): { provider: string; model: string } {
  const normalized = normalizeModel(value);
  if (normalized) return { provider: DEFAULT_PROVIDER, model: normalized.slice("groq:".length) };
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  return { provider: DEFAULT_PROVIDER, model: idx > 0 ? trimmed.slice(idx + 1).trim() : trimmed };
}

export function buildModel(provider: string, model: string): string {
  return `${provider}:${model.trim()}`;
}

export function getProvider(id: string): ProviderInfo {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}
