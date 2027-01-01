import { forgetWorkspace } from "@/lib/promptDraft";
import { API, errorText } from "@/lib/api";
import type { Workspace } from "@/lib/types";

/** One row of GET /workspaces. */
export interface SavedWorkspace {
  thread_id: string;
  name?: string | null;
  created_at: string | null;
  /** When it last ran or was renamed. */
  updated_at?: string | null;
  tokens: number;
  completed: boolean;
  status?: "new" | "running" | "in_progress" | "completed";
}

/** A workspace's state in words, and the colour of its label. */
export function workspaceStatus({ status, completed }: SavedWorkspace): { label: string; tone: "idle" | "running" | "success" } {
  if (status === "running") return { label: "Working now", tone: "running" };
  if (completed) return { label: "Completed", tone: "success" };
  return { label: status === "new" ? "Not started" : "Not finished", tone: "idle" };
}

export const UNTITLED = "Untitled Workspace";

export function makeWorkspaceId(): string {
  return `ws_${crypto.randomUUID()}`;
}

/** A name for a workspace nobody named: the start of its first prompt. */
export function nameFromPrompt(prompt: string): string {
  const [first = ""] = prompt.trim().split(/\n|[.!?](?:\s|$)/, 1);
  const line = first.replace(/\s+/g, " ").trim();
  if (line.length <= 48) return line || UNTITLED;
  const cut = line.slice(0, 48);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 24 ? cut.lastIndexOf(" ") : 48).replace(/[,;:]$/, "")}…`;
}

const MAX_RECENT = 8;

/**
 * The sidebar's list: workspaces only this tab knows about first (a new one is
 * saved by its first run), then the saved ones. The open one is always listed.
 */
export function mergeRecent(known: Workspace[], saved: SavedWorkspace[], activeId: string): Workspace[] {
  const names = new Map(known.map((ws) => [ws.id, ws.name]));
  const savedIds = new Set(saved.map((ws) => ws.thread_id));
  const all: Workspace[] = [
    ...known.filter((ws) => !savedIds.has(ws.id)),
    ...saved.map((ws) => ({
      id: ws.thread_id,
      name: ws.name || names.get(ws.thread_id) || UNTITLED,
      usedAt: ws.status === "new" ? 0 : Date.parse(ws.updated_at ?? ws.created_at ?? "") || 0,
    })),
  ];
  const active = all.find((ws) => ws.id === activeId);
  if (!active) return [{ id: activeId, name: UNTITLED, usedAt: 0 }, ...all].slice(0, MAX_RECENT);
  const recent = all.slice(0, MAX_RECENT);
  return recent.includes(active) ? recent : [...recent.slice(0, -1), active];
}

export async function listWorkspaces(signal?: AbortSignal): Promise<SavedWorkspace[]> {
  const response = await fetch(`${API}/workspaces`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(await errorText(response, "Unable to load workspaces"));
  return (await response.json()).workspaces ?? [];
}

export async function deleteWorkspace(id: string): Promise<void> {
  const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok) throw new Error(await errorText(response, "Unable to delete the workspace"));
  forgetWorkspace(id);
}

export async function duplicateWorkspace(id: string): Promise<string> {
  const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/duplicate`, { method: "POST" });
  if (!response.ok) throw new Error(await errorText(response, "Unable to duplicate the workspace"));
  return (await response.json()).workspace_id;
}

export async function saveWorkspaceName(id: string, name: string): Promise<void> {
  const response = await fetch(`${API}/workspace/${encodeURIComponent(id)}/name`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(await errorText(response, "Could not save the name"));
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

/** Exports files as a zip (downloaded) or to S3. Resolves to what happened. */
export async function exportFiles(
  workspaceId: string,
  destination: string,
  files: { path: string; content: string; language: string }[],
  delivery: "download" | "s3" = "download"
): Promise<string> {
  const response = await fetch(`${API}/deploy/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspace_id: workspaceId, destination, files, delivery }),
  });
  if (!response.ok) throw new Error(await errorText(response, "Export failed"));
  if (response.headers.get("content-type")?.includes("application/json")) {
    return `Uploaded to S3: ${(await response.json()).key}`;
  }
  const url = URL.createObjectURL(await response.blob());
  const name = `agentsphere-${destination}.zip`;
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  URL.revokeObjectURL(url);
  return `Downloaded ${name}`;
}
