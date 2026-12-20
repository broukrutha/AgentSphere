export interface ProviderInfo {
  id: string;
  label: string;
  /** Env var the backend needs; null = none required. */
  keyEnv: string | null;
  /** Suggested models. Anything else can be typed via "Custom model ID". */
  models: string[];
  note?: string;
}

// The backend runs on Groq only (see backend/core/common.py). It rejects any
// other provider with HTTP 400, so only Groq is offered here. Earlier this list
// showed Gemini, OpenAI, Anthropic and others: picking one saved fine, but the
// backend silently replaced it with the default Groq model at run time.
export const PROVIDERS: ProviderInfo[] = [
  {
    id: "groq",
    label: "Groq",
    keyEnv: "GROQ_API_KEY",
    models: [
      "openai/gpt-oss-20b",
      "openai/gpt-oss-120b",
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "qwen/qwen3-32b",
    ],
    note: "Free tier available. Full model list: console.groq.com/docs/models",
  },
];

export const DEFAULT_PROVIDER = "groq";

const PROVIDER_IDS = new Set(PROVIDERS.map((p) => p.id));

/** Mirrors backend normalize_groq_model(): split a stored string into provider + model. */
export function parseModel(value: string): { provider: string; model: string } {
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  if (idx > 0) {
    const head = trimmed.slice(0, idx).toLowerCase();
    const rest = trimmed.slice(idx + 1).trim();
    if (PROVIDER_IDS.has(head) && rest) return { provider: head, model: rest };
  }
  return { provider: DEFAULT_PROVIDER, model: trimmed };
}

export function buildModel(provider: string, model: string): string {
  return `${provider}:${model.trim()}`;
}

export function getProvider(id: string): ProviderInfo {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}
