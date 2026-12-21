import { apiFetch, errorText } from "@/lib/api";

export function makeWorkspaceId(): string {
  return `ws_${crypto.randomUUID()}`;
}

export async function saveWorkspaceName(id: string, name: string): Promise<void> {
  const response = await apiFetch(`/workspace/${encodeURIComponent(id)}/name`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(await errorText(response));
}

export async function fetchWorkspaceName(id: string): Promise<string | null> {
  try {
    const response = await apiFetch(`/workspace/${encodeURIComponent(id)}/name`);
    if (!response.ok) return null;
    const data: { name?: string | null } = await response.json();
    return data.name ?? null;
  } catch {
    return null;
  }
}
