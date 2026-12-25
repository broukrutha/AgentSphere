// A tiny store for short messages ("Workspace deleted"). Any code can call
// toast(); components/Toaster.tsx shows them.

export interface Toast {
  id: number;
  message: string;
  tone: "success" | "error" | "info";
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

const emit = () => listeners.forEach((listener) => listener());

export function toast(message: string, tone: Toast["tone"] = "info"): number {
  const id = nextId++;
  // Newest last; three at a time is as many as anyone reads.
  toasts = [...toasts, { id, message, tone }].slice(-3);
  emit();
  return id;
}

export function dismissToast(id: number): void {
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const getToasts = (): Toast[] => toasts;

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
