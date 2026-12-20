"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Sparkles } from "lucide-react";

const LINKS = [
  { href: "/", label: "Workspace" },
  { href: "/workspaces", label: "Workspaces" },
  { href: "/agents", label: "Agents" },
  { href: "/mcp", label: "MCP" },
  { href: "/logs", label: "Logs" },
];

function isActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/" || pathname.startsWith("/workspace/");
  return pathname === href;
}

export default function PageNav() {
  const pathname = usePathname();

  return (
    <header className="glass-panel mb-6 flex h-14 w-full items-center gap-4 px-4 md:px-5">
      <Link href="/" className="flex shrink-0 items-center gap-2.5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
          <Sparkles size={15} className="text-white" />
        </div>
        <div className="hidden bg-gradient-to-r from-accent-soft to-accent bg-clip-text text-[14px] font-semibold tracking-tight text-transparent sm:block">
          AgentSphere
        </div>
      </Link>

      <nav className="ml-2 flex items-center gap-1">
        {LINKS.map(({ href, label }) => (
          <Link
            key={href}
            href={href}
            className={`rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
              isActive(pathname, href)
                ? "bg-accent-soft/25 text-accent"
                : "text-gray-500 hover:bg-white/60 hover:text-gray-800"
            }`}
          >
            {label}
          </Link>
        ))}
      </nav>
    </header>
  );
}