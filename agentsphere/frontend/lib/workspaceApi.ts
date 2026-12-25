export function normalizeBaseUrl(url: string | undefined, fallback: string): string {
  const trimmed = (url ?? "").trim();
  const base = trimmed || fallback;
  return base.replace(/\/+$/, "");
}

export const API_BASE_URL = normalizeBaseUrl(
  process.env.NEXT_PUBLIC_API_URL,
  "http://localhost:8000"
);

export const WS_BASE_URL = normalizeBaseUrl(
  process.env.NEXT_PUBLIC_WS_URL,
  "ws://localhost:8000"
);

const DEFAULT_TIMEOUT_MS = 10_000;

export function withTimeoutSignal(
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);

  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function formatPydanticErrors(detail: unknown[]): string {
  const parts: string[] = [];
  for (const item of detail) {
    if (typeof item === "string" && item.trim()) {
      parts.push(item.trim());
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const msg = typeof entry.msg === "string" ? entry.msg.trim() : "";
    const loc = Array.isArray(entry.loc)
      ? entry.loc
          .filter((segment): segment is string | number => typeof segment === "string" || typeof segment === "number")
          .filter((segment, idx) => !(idx === 0 && segment === "body"))
          .join(".")
      : "";
    if (loc && msg) parts.push(`${loc}: ${msg}`);
    else if (msg) parts.push(msg);
  }
  return parts.join("; ");
}

export async function extractApiError(res: Response, fallback: string): Promise<string> {
  const raw = await res.text().catch(() => "");
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.detail === "string" && obj.detail.trim()) return obj.detail.trim();
      if (Array.isArray(obj.detail)) {
        const formatted = formatPydanticErrors(obj.detail);
        if (formatted) return formatted;
      }
      if (obj.detail && typeof obj.detail === "object") {
        return JSON.stringify(obj.detail);
      }
      if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
      if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
    }
  } catch {
    // Plain text error body.
  }

  return trimmed || fallback;
}

export function makeWorkspaceId(): string {
  if (typeof crypto !== "undefined") {
    if (typeof crypto.randomUUID === "function") {
      return `ws_${crypto.randomUUID()}`;
    }
    if (typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      // RFC 4122 version 4 UUID bits.
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `ws_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  throw new Error("Secure random generator is unavailable in this environment.");
}

export async function saveWorkspaceName(
  id: string,
  name: string,
  signal?: AbortSignal
): Promise<void> {
  const timeout = withTimeoutSignal(signal);
  try {
    const response = await fetch(`${API_BASE_URL}/workspace/${encodeURIComponent(id)}/name`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      signal: timeout.signal,
    });
    if (!response.ok) {
      const detail = await extractApiError(response, `Could not save name (HTTP ${response.status})`);
      throw new Error(detail);
    }
  } finally {
    timeout.cleanup();
  }
}

export async function fetchWorkspaceName(
  id: string,
  signal?: AbortSignal
): Promise<string | null> {
  const timeout = withTimeoutSignal(signal);
  try {
    const response = await fetch(`${API_BASE_URL}/workspace/${encodeURIComponent(id)}/name`, {
      cache: "no-store",
      signal: timeout.signal,
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const name = (data as Record<string, unknown>).name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  } finally {
    timeout.cleanup();
  }
}