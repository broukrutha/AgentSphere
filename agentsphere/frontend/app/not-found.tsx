import type { Metadata } from "next";
import Link from "next/link";
import Page from "@/components/Page";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <Page
      title="Not found"
      intro="The link may be old, or the address mistyped. Your workspaces are safe."
      action={
        <div className="flex flex-wrap gap-2.5">
          <Link href="/workspaces" className="btn btn-primary">
            Open workspaces
          </Link>
          <Link href="/" className="btn btn-ghost">
            Go to the start
          </Link>
        </div>
      }
    />
  );
}
