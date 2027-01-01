import { ACTIVE_KEY } from "./headScript";

// Unsaved work belongs to this tab. File contents, paths and conversation
// history never go into this store.
const PREFIX = "agentsphere_prompt_v1:";
export interface PromptDraft {
  text: string;
  target?: string;
  reviewFiles?: boolean;
}

export function loadDraft(id: string): PromptDraft | undefined {
  if (!id) return;
  try {
    const raw = sessionStorage.getItem(PREFIX + id);
    if (!raw) return;
    const value = JSON.parse(raw);
    if (!value || typeof value.text !== "string" || !value.text.trim()) return;
    return {
      text: value.text,
      target: typeof value.target === "string" ? value.target : "",
      reviewFiles: value.reviewFiles === true,
    };
  } catch {
    return undefined;
  }
}

export function storeDraft(id: string, draft?: PromptDraft): boolean {
  if (!id) return false;
  try {
    if (!draft?.text.trim()) sessionStorage.removeItem(PREFIX + id);
    else sessionStorage.setItem(PREFIX + id, JSON.stringify({
      text: draft.text, target: draft.target, reviewFiles: draft.reviewFiles,
    }));
    return true;
  } catch {
    // A full store must not bring back a previous revision as the latest one.
    try { sessionStorage.removeItem(PREFIX + id); } catch { /* storage disabled */ }
    return false;
  }
}

/** A first prompt may have a local draft before the server knows the workspace. */
export function draftIds(): string[] {
  const ids: string[] = [];
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const id = key.slice(PREFIX.length);
      if (loadDraft(id)) ids.push(id);
    }
  } catch { /* storage disabled */ }
  return ids;
}

export function lastWorkspace(): string | null {
  // Changing workspace in a second tab should not redirect a reload in this one.
  try {
    const active = sessionStorage.getItem(ACTIVE_KEY);
    if (active) return active;
  } catch { /* session storage disabled */ }
  try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
}

export function rememberWorkspace(id: string) {
  try { sessionStorage.setItem(ACTIVE_KEY, id); } catch { /* storage disabled */ }
  try { localStorage.setItem(ACTIVE_KEY, id); } catch { /* storage disabled */ }
}

export function forgetWorkspace(id: string) {
  storeDraft(id);
  for (const storage of ["sessionStorage", "localStorage"] as const) {
    try {
      if (window[storage].getItem(ACTIVE_KEY) === id) window[storage].removeItem(ACTIVE_KEY);
    } catch { /* storage disabled */ }
  }
}
