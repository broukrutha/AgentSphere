"use client";

import dynamic from "next/dynamic";
import { useEffect, useState, type ReactNode } from "react";
import SiteHeader from "@/components/SiteHeader";
import StageRoot from "@/components/stage/Stage";
import Toaster from "@/components/Toaster";
import { PALETTE_EVENT } from "@/lib/palette";

// Downloaded the first time it opens.
const CommandPalette = dynamic(() => import("@/components/CommandPalette"), { ssr: false });

/** What exists once for the whole app: the stage, the header, the command palette and toasts. */
export default function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const show = () => {
      // One modal at a time: ignore the shortcut while a dialog is open.
      if (document.querySelector("dialog:modal")) return;
      setLoaded(true);
      setOpen(true);
    };
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        show();
      }
    };
    window.addEventListener(PALETTE_EVENT, show);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(PALETTE_EVENT, show);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <>
      <StageRoot>
        <SiteHeader />
        {children}
      </StageRoot>
      {loaded && <CommandPalette open={open} onClose={() => setOpen(false)} />}
      <Toaster />
    </>
  );
}
