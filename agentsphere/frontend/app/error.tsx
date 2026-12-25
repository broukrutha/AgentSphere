"use client";

import { useEffect } from "react";
import Link from "next/link";

/** Shown when a page crashes, in place of a blank screen. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="app-canvas flex items-center justify-center p-4">
      <div role="alert" className="panel max-w-md p-8 text-center">
        <h1 className="text-xl font-semibold tracking-tight text-ink">This page hit an error</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
          Runs keep going on the server, so nothing you started is lost. Try again, or open your workspaces.
        </p>
        {error.message && (
          <p className="mt-4 break-words rounded-lg bg-surface-sunken px-3 py-2 text-left font-mono text-xs text-ink-soft">
            {error.message}
          </p>
        )}
        <div className="mt-6 flex justify-center gap-2">
          <button type="button" onClick={reset} className="btn btn-primary">
            Try again
          </button>
          <Link href="/workspaces" className="btn btn-ghost">
            Open workspaces
          </Link>
        </div>
      </div>
    </main>
  );
}
