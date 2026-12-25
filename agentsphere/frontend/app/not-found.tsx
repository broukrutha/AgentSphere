import type { Metadata } from "next";
import Link from "next/link";
import PageNav from "@/components/PageNav";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <main className="app-canvas p-4 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />
        <div data-reveal="up" className="panel mx-auto mt-[12vh] max-w-md p-8 text-center">
          <h1 className="text-xl font-semibold tracking-tight text-ink">This page doesn&apos;t exist</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
            The link may be old, or the address mistyped. Your workspaces are safe.
          </p>
          <div className="mt-6 flex justify-center gap-2">
            <Link href="/workspaces" className="btn btn-primary">
              Open workspaces
            </Link>
            <Link href="/" className="btn btn-ghost">
              Go to the canvas
            </Link>
          </div>
        </div>
      </div>
    </main>
  );
}
