import Link from "next/link";
import { Compass } from "lucide-react";

export default function NotFound() {
  return (
    <main className="app-canvas flex min-h-screen items-center justify-center p-6">
      <section className="glass-panel w-full max-w-md p-8 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
          <Compass size={22} aria-hidden="true" />
        </div>
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--accent)]">
          404
        </p>
        <h1 className="mt-1 text-lg font-semibold text-gray-900">Page not found</h1>
        <p className="mt-2 text-sm text-gray-600">
          The workspace or page you requested does not exist or may have been removed.
        </p>
        <div className="mt-6 flex items-center justify-center gap-3">
          <Link href="/" className="btn-primary">
            Open workspace
          </Link>
          <Link href="/workspaces" className="btn-ghost">
            All workspaces
          </Link>
        </div>
      </section>
    </main>
  );
}
