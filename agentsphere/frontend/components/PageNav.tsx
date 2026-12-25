"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef } from "react";
import { PaletteButton } from "@/components/AppShell";
import Logo from "@/components/Logo";
import ThemeToggle from "@/components/ThemeToggle";
import { useSlidingIndicator, type IndicatorBox } from "@/hooks/useMotion";

const LINKS = [
  { href: "/", label: "Canvas" },
  { href: "/workspaces", label: "Workspaces" },
  { href: "/agents", label: "Agents" },
  { href: "/mcp", label: "MCP" },
  { href: "/logs", label: "Logs" },
];

// Each page mounts its own PageNav, so the indicator's last position is kept
// at module scope: on navigation it slides from the previous tab to the new one.
const indicatorMemory: { last: IndicatorBox | null } = { last: null };

export default function PageNav() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  useSlidingIndicator(navRef, indicatorRef, pathname, indicatorMemory);

  return (
    <header data-reveal="down" className="panel mb-6 flex h-14 w-full items-center gap-2 px-3 sm:gap-4 md:mb-8 md:px-4">
      <Link href="/" aria-label="AgentSphere home" className="rounded-[9px]">
        <Logo wordmark="hidden lg:block" />
      </Link>

      {/* Scrolls sideways on narrow screens so every tab stays reachable. */}
      <nav ref={navRef} aria-label="Main" className="no-scrollbar scroll-fade relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
        <span
          ref={indicatorRef}
          aria-hidden
          className="pointer-events-none absolute left-0 top-0 rounded-lg bg-accent-soft opacity-0"
        />
        {LINKS.map(({ href, label }) => {
          const active = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              data-active={active}
              aria-current={active ? "page" : undefined}
              className={`relative z-10 flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg px-3 text-[13px] font-medium transition-colors ${
                active ? "text-accent-fg" : "text-ink-muted hover:text-ink"
              }`}
            >
              {label}
            </Link>
          );
        })}
      </nav>

      <PaletteButton className="shrink-0 md:w-52 lg:w-64" />
      <ThemeToggle />
    </header>
  );
}
