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
    id: "gemini",
    label: "Google Gemini",
    keyEnv: "GEMINI_API_KEY",
    models: ["gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro"],
    note: "Free tier available (rate-limited). Key: aistudio.google.com/apikey",
  },
  {
    id: "openai",
    label: "OpenAI",
    keyEnv: "OPENAI_API_KEY",
    models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
    models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  },
  {
    id: "groq",
    label: "Groq",
    keyEnv: "GROQ_API_KEY",
    models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-120b"],
    note: "Free tier available.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    keyEnv: "OPENROUTER_API_KEY",
    models: [
      "meta-llama/llama-3.3-70b-instruct:free",
      "deepseek/deepseek-chat-v3-0324:free",
    ],
    note: "Hundreds of models; use the Custom model ID option for any of them.",
  },
  {
    id: "together",
    label: "Together AI",
    keyEnv: "TOGETHER_API_KEY",
    models: ["meta-llama/Llama-3.3-70B-Instruct-Turbo"],
  },
  {
    id: "mistral",
    label: "Mistral",
    keyEnv: "MISTRAL_API_KEY",
    models: ["mistral-small-latest", "mistral-large-latest", "codestral-latest"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    keyEnv: "DEEPSEEK_API_KEY",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "xai",
    label: "xAI",
    keyEnv: "XAI_API_KEY",
    models: ["grok-3-mini"],
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    keyEnv: "HF_TOKEN",
    models: ["Qwen/Qwen2.5-Coder-7B-Instruct", "Qwen/Qwen2.5-Coder-32B-Instruct"],
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    keyEnv: null,
    models: ["llama3.1:8b", "qwen2.5-coder:7b"],
    note: "Runs on your machine. Set OLLAMA_BASE_URL if not on the default port.",
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible",
    keyEnv: "CUSTOM_API_KEY",
    models: [],
    note: "Set CUSTOM_BASE_URL (and CUSTOM_API_KEY if needed) in backend/.env.",
  },
];

const PROVIDER_IDS = new Set(PROVIDERS.map((p) => p.id));

/** Mirrors backend resolve_model(): split a stored string into provider + model. */
export function parseModel(value: string): { provider: string; model: string } {
  const trimmed = (value ?? "").trim();
  const idx = trimmed.indexOf(":");
  if (idx > 0) {
    const head = trimmed.slice(0, idx).toLowerCase();
    const rest = trimmed.slice(idx + 1).trim();
    if (PROVIDER_IDS.has(head) && rest) return { provider: head, model: rest };
  }
  const low = trimmed.toLowerCase();
  if (low.startsWith("gemini")) return { provider: "gemini", model: trimmed };
  if (/^(gpt-|chatgpt|o1|o3|o4)/.test(low)) return { provider: "openai", model: trimmed };
  if (low.startsWith("claude")) return { provider: "anthropic", model: trimmed };
  if (trimmed.includes("/")) return { provider: "huggingface", model: trimmed };
  return { provider: "gemini", model: trimmed };
}

export function buildModel(provider: string, model: string): string {
  return `${provider}:${model.trim()}`;
}

export function getProvider(id: string): ProviderInfo {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}