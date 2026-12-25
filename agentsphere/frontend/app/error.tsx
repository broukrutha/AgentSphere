"use client";

import { useEffect } from "react";
import Link from "next/link";
import StagePage from "@/components/stage/StagePage";

/** Shown when a page crashes, in place of a blank screen. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <StagePage
      word="Error"
      scene={{ name: "page", show: "dust" }}
      intro={<p role="alert">This page crashed. Runs keep going on the server, so nothing you started is lost.</p>}
      action={
        <div className="flex flex-wrap gap-2.5">
          <button type="button" onClick={reset} className="pill">
            Try again
          </button>
          <Link href="/workspaces" className="pill pill-ghost">
            Open workspaces
          </Link>
        </div>
      }
    >
      {error.message && <p className="mt-8 break-words border-t border-line-strong pt-5 font-mono text-[14px] text-ink-soft">{error.message}</p>}
    </StagePage>
  );
}
