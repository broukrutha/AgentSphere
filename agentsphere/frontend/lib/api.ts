export const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/** FastAPI errors look like {"detail": "..."}: show just the message. */
export async function errorText(response: Response, fallback: string): Promise<string> {
  const raw = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed.detail === "string") return parsed.detail;
    return JSON.stringify(parsed.detail ?? parsed);
  } catch {
    return raw || `${fallback} (HTTP ${response.status})`;
  }
}

/** What went wrong, in words. fetch() rejects with a bare "Failed to fetch". */
export function reasonOf(error: unknown): string {
  if (error instanceof TypeError) return "The backend is not reachable. Check that it is running.";
  return error instanceof Error ? error.message : String(error);
}

/** fetch() that reads JSON and rejects with the server's own message. */
export async function fetchJson<T>(path: string, fallback: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, init);
  if (!response.ok) throw new Error(await errorText(response, fallback));
  return response.json();
}
