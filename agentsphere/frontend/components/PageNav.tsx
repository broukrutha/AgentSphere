"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef } from "react";
import { Sparkles } from "lucide-react";
import { EASE, MOTION_OK, REDUCED, gsap, useGSAP } from "@/lib/motion";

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

// Each page mounts its own PageNav, so the indicator's last position is kept
// at module scope: on navigation it slides from the previous tab to the new one.
let lastIndicator: { x: number; width: number } | null = null;

export default function PageNav() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);

  useGSAP(
    () => {
      const nav = navRef.current;
      const indicator = indicatorRef.current;
      if (!nav || !indicator) return;

      const measure = () => {
        const active = nav.querySelector<HTMLElement>('[data-active="true"]');
        return active ? { x: active.offsetLeft, width: active.offsetWidth } : null;
      };
      const target = measure();
      if (!target) {
        gsap.set(indicator, { opacity: 0 });
        return;
      }

      // Keep the active tab in view when the tab row is scrollable.
      const active = nav.querySelector<HTMLElement>('[data-active="true"]');
      if (active && nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft = Math.max(0, active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2);
      }

      gsap.set(indicator, { opacity: 1, ...(lastIndicator ?? target) });
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.to(indicator, { ...target, duration: 0.55, ease: EASE.out });
      });
      mm.add(REDUCED, () => {
        gsap.set(indicator, target);
      });
      lastIndicator = target;

      // Web fonts can change link widths after first paint: re-measure once.
      document.fonts?.ready.then(() => {
        const settled = measure();
        if (settled && !gsap.isTweening(indicator)) {
          gsap.set(indicator, settled);
          lastIndicator = settled;
        }
      });
    },
    { dependencies: [pathname], scope: navRef }
  );

  return (
    <header data-reveal="down" className="glass-panel mb-6 flex h-14 w-full items-center gap-4 px-4 md:px-5">
      <Link href="/" aria-label="AgentSphere home" className="flex shrink-0 items-center gap-2.5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
          <Sparkles size={15} className="text-white" />
        </div>
        <div className="hidden bg-gradient-to-r from-accent-soft to-accent bg-clip-text text-[14px] font-semibold tracking-tight text-transparent sm:block">
          AgentSphere
        </div>
      </Link>

      {/* Scrolls sideways on narrow screens so every tab stays reachable. */}
      <nav
        ref={navRef}
        aria-label="Main"
        className="relative ml-2 flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <span
          ref={indicatorRef}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 rounded-lg bg-accent-soft/25 opacity-0"
        />
        {LINKS.map(({ href, label }) => {
          const active = isActive(pathname, href);
          return (
            <Link
              key={href}
              href={href}
              data-active={active}
              aria-current={active ? "page" : undefined}
              className={`relative z-10 shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
                active ? "text-accent" : "text-gray-500 hover:bg-white/60 hover:text-gray-800"
              }`}
            >
              {label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
