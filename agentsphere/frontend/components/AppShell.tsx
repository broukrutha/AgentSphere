"use client";

import dynamic from "next/dynamic";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Search } from "lucide-react";
import Toaster from "@/components/Toaster";

// Downloaded the first time it opens.
const CommandPalette = dynamic(() => import("@/components/CommandPalette"), { ssr: false });

const OPEN_EVENT = "agentsphere:palette";
const openPalette = () => window.dispatchEvent(new Event(OPEN_EVENT));

/** Things that exist once for the whole app: command palette and toasts. */
export default function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const show = () => {
      // One modal at a time: ignore the shortcut while a dialog is open.
      if (document.querySelector("dialog[open]")) return;
      setLoaded(true);
      setOpen(true);
    };
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        show();
      }
    };
    window.addEventListener(OPEN_EVENT, show);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN_EVENT, show);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <>
      {children}
      {loaded && <CommandPalette open={open} onClose={() => setOpen(false)} />}
      <Toaster />
    </>
  );
}

const never = () => () => {};
const isMac = () => /mac|iphone|ipad/i.test(navigator.platform);

/** The search box in both nav bars; opens the command palette. */
export function PaletteButton({ className = "" }: { className?: string }) {
  const mac = useSyncExternalStore(never, isMac, () => false);
  return (
    <button
      type="button"
      onClick={openPalette}
      aria-haspopup="dialog"
      aria-keyshortcuts="Meta+K Control+K"
      className={`group flex h-9 items-center gap-2 rounded-[9px] border border-line bg-surface-raised px-2.5 text-[13px] text-ink-muted transition-colors hover:border-line-strong hover:text-ink-soft ${className}`}
    >
      <Search size={15} className="shrink-0" aria-hidden />
      <span className="sr-only md:not-sr-only md:min-w-0 md:!truncate">Search or jump to…</span>
      <span className="kbd ml-auto hidden shrink-0 lg:inline-flex" aria-hidden>
        {mac ? "⌘K" : "Ctrl K"}
      </span>
    </button>
  );
}
