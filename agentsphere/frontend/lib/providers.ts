export interface ProviderInfo {
  id: string;
  label: string;
  /** Env var the backend needs; null = none required. */
  keyEnv: string | null;
  /** Suggested models. Anything else can be typed via "Custom model ID". */
  models: string[];
  note?: string;
}

// The backend runs on Groq and Google Gemini (backend/core/llm) and rejects
// any other provider with HTTP 400. With both keys set, a model that fails
// falls over to the same tier on the other provider.
export const PROVIDERS: ProviderInfo[] = [
  {
    id: "groq",
    label: "Groq",
    keyEnv: "GROQ_API_KEY",
    models: [
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "meta-llama/llama-4-maverick-17b-128e-instruct",
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "moonshotai/kimi-k2-instruct",
      "qwen/qwen3-32b",
    ],
    note: "Fastest responses. Free tier available. Models: console.groq.com/docs/models",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    keyEnv: "GEMINI_API_KEY",
    models: [
      "gemini-flash-latest",
      "gemini-flash-lite-latest",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
    ],
    note: "Long context and live Google Search grounding. Key: aistudio.google.com/apikey",
  },
];

export const DEFAULT_PROVIDER = "groq";

const PROVIDER_IDS = new Set(PROVIDERS.map((p) => p.id));

function normalizeProviderHead(head: string): string {
  const lowered = head.trim().toLowerCase();
  return lowered === "google" ? "gemini" : lowered;
}

/** True when `value` starts with a `provider:` prefix outside Groq/Gemini (or google alias). */
export function isUnsupportedProviderPrefix(value: string): boolean {
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return false;
  return !PROVIDER_IDS.has(normalizeProviderHead(trimmed.slice(0, idx)));
}

/** Mirrors backend core/llm/models.parse_model(): split a stored string into provider + model. */
export function parseModel(value: string): { provider: string; model: string } {
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  if (idx > 0) {
    const head = normalizeProviderHead(trimmed.slice(0, idx));
    let rest = trimmed.slice(idx + 1).trim();
    if (head === "gemini") rest = rest.replace(/^models\//i, "");
    return { provider: head, model: rest };
  }
  if (/^(models\/)?(gemini|learnlm)/i.test(trimmed)) {
    return { provider: "gemini", model: trimmed.replace(/^models\//i, "") };
  }
  return { provider: DEFAULT_PROVIDER, model: trimmed };
}

/** Returns an error message when the model string is invalid or uses an unsupported provider, else null. */
export function validateModel(value: string): string | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "Model ID is required.";
  if (isUnsupportedProviderPrefix(trimmed)) {
    const provider = normalizeProviderHead(trimmed.slice(0, trimmed.indexOf(":")));
    return `Unsupported provider "${provider}". Choose Groq or Gemini.`;
  }
  const parsed = parseModel(trimmed);
  if (!parsed.model) return "Model ID is required.";
  return null;
}

export function buildModel(provider: string, model: string): string {
  const normalizedProvider = normalizeProviderHead(provider);
  let clean = (model ?? "").trim();
  const escaped = normalizedProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixRe =
    normalizedProvider === "gemini"
      ? /^(?:gemini|google)\s*:/i
      : new RegExp(`^${escaped}\\s*:`, "i");
  while (prefixRe.test(clean)) {
    clean = clean.replace(prefixRe, "").trim();
  }
  if (normalizedProvider === "gemini") {
    clean = clean.replace(/^models\//i, "");
  }
  return `${normalizedProvider}:${clean}`;
}

export function getProvider(id: string): ProviderInfo {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}
