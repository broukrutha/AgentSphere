const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export function makeWorkspaceId(): string {
  return `ws_${crypto.randomUUID()}`;
}

export async function saveWorkspaceName(id: string, name: string): Promise<void> {
  const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/name`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(detail || `Could not save name (HTTP ${response.status})`);
  }
}

export async function fetchWorkspaceName(id: string): Promise<string | null> {
  try {
    const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/name`, {
      cache: "no-store",
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.name ?? null;
  } catch {
    return null;
  }
}