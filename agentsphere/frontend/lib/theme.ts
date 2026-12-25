"use client";

import { useSyncExternalStore } from "react";
import { STORAGE_KEY } from "@/lib/headScript";

export type Theme = "light" | "dark";

const CHANGE_EVENT = "agentsphere:theme";

function apply(theme: Theme): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* storage blocked: the choice lasts until reload */
  }
  apply(theme);
}

const current = (): Theme => (document.documentElement.classList.contains("dark") ? "dark" : "light");

function subscribe(onChange: () => void): () => void {
  // Follow the system while the user has not picked a theme.
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const onSystem = () => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(STORAGE_KEY);
    } catch {
      /* storage blocked */
    }
    if (!saved) apply(system.matches ? "dark" : "light");
  };
  // Another tab changed the theme.
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY && (event.newValue === "dark" || event.newValue === "light")) {
      apply(event.newValue);
    }
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  system.addEventListener("change", onSystem);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
    system.removeEventListener("change", onSystem);
  };
}

/** The active theme; undefined on the server and during hydration. */
export function useTheme(): Theme | undefined {
  return useSyncExternalStore<Theme | undefined>(subscribe, current, () => undefined);
}
