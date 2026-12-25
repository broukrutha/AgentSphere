// The backend's /health report, reduced to what the UI shows: which model
// providers have a key, and whether any model can answer at all.

export interface ProviderHealth {
  id: "groq" | "gemini" | string;
  name: string;
  configured: boolean;
  keyEnv: string;
  fast?: string;
  strong?: string;
}

export interface LlmHealth {
  providers: ProviderHealth[];
  /** True once at least one provider has a key. */
  ready: boolean;
  /** Web search backends available to the researcher. */
  search: string[];
}

const NAMES: Record<string, string> = { groq: "Groq", gemini: "Gemini" };

export function parseHealth(body: unknown): LlmHealth | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const raw =
    b.providers && typeof b.providers === "object" && !Array.isArray(b.providers)
      ? (b.providers as Record<string, unknown>)
      : {};
  const providers: ProviderHealth[] = Object.entries(raw)
    .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))
    .map(([id, v]) => {
      const p = v as Record<string, unknown>;
      return {
        id,
        name: Object.hasOwn(NAMES, id) ? NAMES[id] : id,
        configured: p.configured === true,
        keyEnv: typeof p.key_env === "string" ? p.key_env : `${id.toUpperCase()}_API_KEY`,
        fast: typeof p.fast === "string" ? p.fast : undefined,
        strong: typeof p.strong === "string" ? p.strong : undefined,
      };
    });
  const ready = typeof b.llm_ready === "boolean" ? b.llm_ready : providers.some((p) => p.configured);
  const search = Array.isArray(b.search) ? b.search.filter((s): s is string => typeof s === "string") : [];
  return { providers, ready, search };
}
