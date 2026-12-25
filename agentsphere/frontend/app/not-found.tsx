import type { Metadata } from "next";
import Link from "next/link";
import StagePage from "@/components/stage/StagePage";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <StagePage
      word="Not found"
      scene={{ name: "page", show: "scatter" }}
      intro="The link may be old, or the address mistyped. Your workspaces are safe."
      action={
        <div className="flex flex-wrap gap-2.5">
          <Link href="/workspaces" className="pill">
            Open workspaces
          </Link>
          <Link href="/" className="pill pill-ghost">
            Go to the start
          </Link>
        </div>
      }
    />
  );
}
