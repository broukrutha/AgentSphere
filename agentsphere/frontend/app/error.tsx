"use client";

import { useEffect } from "react";
import Link from "next/link";
import Page from "@/components/Page";

/** Shown when a page crashes, in place of a blank screen. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <Page
      title="Error"
      intro={<p role="alert">This page crashed. Runs keep going on the server, so nothing you started is lost.</p>}
      action={
        <div className="flex flex-wrap gap-2.5">
          <button type="button" onClick={reset} className="btn btn-primary">
            Try again
          </button>
          <Link href="/workspaces" className="btn btn-ghost">
            Open workspaces
          </Link>
        </div>
      }
    >
      {error.message && <p className="mt-8 break-words border-t border-line pt-5 font-mono text-[14px] text-ink-soft">{error.message}</p>}
    </Page>
  );
}
