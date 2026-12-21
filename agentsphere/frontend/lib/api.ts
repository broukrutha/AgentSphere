/**
 * One place for backend URLs, the optional API key and error text.
 *
 * NEXT_PUBLIC_API_URL  http(s) base of the FastAPI backend (default http://localhost:8000)
 * NEXT_PUBLIC_WS_URL   optional ws(s) base; with or without a trailing "/ws".
 *                      Derived from NEXT_PUBLIC_API_URL when unset.
 * NEXT_PUBLIC_AGENTSPHERE_API_KEY  optional. Anything NEXT_PUBLIC_ is visible in
 *                      the browser bundle, so only bake a key in for a private
 *                      deployment. Otherwise leave it empty: the UI asks for the
 *                      key when the backend answers 401 and keeps it in this
 *                      browser's localStorage.
 */

export const API_KEY_STORAGE = "agentsphere.apiKey";
export const WS_SUBPROTOCOL = "agentsphere";
const DEFAULT_API_URL = "http://localhost:8000";

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

export function normalizeApiBase(raw: string | undefined | null): string {
  const value = (raw ?? "").trim();
  return stripTrailingSlashes(value || DEFAULT_API_URL);
}

/** ws(s) base URL without a trailing "/ws": the socket path is appended later. */
export function normalizeWsBase(raw: string | undefined | null, apiBase: string): string {
  let value = (raw ?? "").trim();
  if (!value) {
    value = apiBase.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
  }
  value = stripTrailingSlashes(value);
  if (value.toLowerCase().endsWith("/ws")) value = value.slice(0, -3);
  return stripTrailingSlashes(value);
}

export function apiBaseUrl(): string {
  return normalizeApiBase(process.env.NEXT_PUBLIC_API_URL);
}

export function wsBaseUrl(): string {
  return normalizeWsBase(process.env.NEXT_PUBLIC_WS_URL, apiBaseUrl());
}

export function workspaceSocketUrl(workspaceId: string): string {
  return `${wsBaseUrl()}/ws/${encodeURIComponent(workspaceId)}`;
}

// ---------------------------------------------------------------------------
// API key (optional)
// ---------------------------------------------------------------------------
export function getApiKey(): string | null {
  const baked = (process.env.NEXT_PUBLIC_AGENTSPHERE_API_KEY ?? "").trim();
  if (baked) return baked;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(API_KEY_STORAGE)?.trim() || null;
  } catch {
    return null;
  }
}

export function setApiKey(key: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (key && key.trim()) window.localStorage.setItem(API_KEY_STORAGE, key.trim());
    else window.localStorage.removeItem(API_KEY_STORAGE);
  } catch {
    // Storage can be disabled (private mode); the user can still bake a key in.
  }
}

/** Ask the user for the backend key after a 401. Returns true if one was entered. */
export function promptForApiKey(): boolean {
  if (typeof window === "undefined") return false;
  const entered = window.prompt(
    "This AgentSphere backend requires an API key (AGENTSPHERE_API_KEY). Enter it to continue:"
  );
  if (!entered || !entered.trim()) return false;
  setApiKey(entered);
  return true;
}

export function authHeaders(key: string | null = getApiKey()): Record<string, string> {
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/** Browsers cannot set headers on a WebSocket handshake, so the key travels
 * as a subprotocol; the server answers with the plain "agentsphere" one. */
export function wsProtocols(key: string | null = getApiKey()): string[] {
  return key ? [WS_SUBPROTOCOL, `bearer.${key}`] : [WS_SUBPROTOCOL];
}

export function apiUrl(path: string): string {
  return `${apiBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(authHeaders())) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return fetch(apiUrl(path), { cache: "no-store", ...init, headers });
}

/** Human-readable error from a failed response (FastAPI {detail} or text). */
export async function errorText(response: Response): Promise<string> {
  const fallback = `Request failed (HTTP ${response.status})`;
  let body = "";
  try {
    body = await response.text();
  } catch {
    return fallback;
  }
  if (!body) return fallback;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "detail" in parsed) {
      const detail = (parsed as { detail: unknown }).detail;
      if (typeof detail === "string") return detail;
      if (Array.isArray(detail)) {
        // Pydantic validation errors: [{loc, msg, ...}]
        return detail
          .map((item) =>
            item && typeof item === "object" && "msg" in item ? String((item as { msg: unknown }).msg) : String(item)
          )
          .join("; ");
      }
    }
  } catch {
    // not JSON
  }
  return body.length > 500 ? `${body.slice(0, 500)}…` : body;
}
