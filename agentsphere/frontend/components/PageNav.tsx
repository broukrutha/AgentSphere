"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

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
  const navRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const prevIndicatorRef = useRef<{ x: number; width: number } | null>(null);
  const [scrollHint, setScrollHint] = useState({ left: false, right: false });

  const updateScrollHints = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const maxScroll = nav.scrollWidth - nav.clientWidth;
    setScrollHint({
      left: maxScroll > 2 && nav.scrollLeft > 2,
      right: maxScroll > 2 && nav.scrollLeft < maxScroll - 2,
    });
  }, []);

  useEffect(() => {
    updateScrollHints();
    window.addEventListener("resize", updateScrollHints);
    return () => window.removeEventListener("resize", updateScrollHints);
  }, [pathname, updateScrollHints]);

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
        prevIndicatorRef.current = null;
        return;
      }

      // Keep the active tab in view when the tab row is scrollable.
      const active = nav.querySelector<HTMLElement>('[data-active="true"]');
      if (active && nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft = Math.max(0, active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2);
      }
      updateScrollHints();

      const prefersMotion =
        typeof window !== "undefined" && window.matchMedia(MOTION_OK).matches;
      const previous = prevIndicatorRef.current;

      gsap.killTweensOf(indicator);
      if (prefersMotion && previous) {
        gsap.set(indicator, { opacity: 1, ...previous });
        gsap.to(indicator, { ...target, duration: 0.45, ease: EASE.out });
      } else {
        gsap.set(indicator, { opacity: 1, ...target });
      }
      prevIndicatorRef.current = target;

      const handleResize = () => {
        const resized = measure();
        gsap.killTweensOf(indicator);
        if (resized) {
          gsap.set(indicator, { opacity: 1, ...resized });
          prevIndicatorRef.current = resized;
        } else {
          gsap.set(indicator, { opacity: 0 });
          prevIndicatorRef.current = null;
        }
        updateScrollHints();
      };
      window.addEventListener("resize", handleResize);

      // Web fonts can change link widths after first paint: re-measure once.
      let cancelled = false;
      document.fonts?.ready.then(() => {
        if (cancelled) return;
        const settled = measure();
        if (settled && !gsap.isTweening(indicator)) {
          gsap.set(indicator, settled);
          prevIndicatorRef.current = settled;
        }
        updateScrollHints();
      });

      return () => {
        cancelled = true;
        window.removeEventListener("resize", handleResize);
        gsap.killTweensOf(indicator);
      };
    },
    { dependencies: [pathname, updateScrollHints], scope: navRef }
  );

  return (
    <header data-reveal="down" className="glass-panel mb-6 flex h-14 w-full items-center gap-4 px-4 md:px-5">
      <Link href="/" aria-label="AgentSphere home" className="flex shrink-0 items-center gap-2.5 rounded-lg">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
          <Sparkles size={15} className="text-white" aria-hidden="true" />
        </div>
        <div className="hidden bg-gradient-to-r from-accent-dim to-accent bg-clip-text text-[14px] font-semibold tracking-tight text-transparent sm:block">
          AgentSphere
        </div>
      </Link>

      {/* Scrolls sideways on narrow screens with edge fades so every tab stays discoverable. */}
      <div className="relative ml-2 flex min-w-0 flex-1 items-center">
        {scrollHint.left && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 z-20 w-6 bg-gradient-to-r from-[#f5f6fa]/95 to-transparent"
          />
        )}
        <nav
          ref={navRef}
          aria-label="Main"
          onScroll={updateScrollHints}
          className="relative flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <span
            ref={indicatorRef}
            aria-hidden="true"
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
                  active ? "text-violet-700" : "text-gray-600 hover:bg-white/60 hover:text-gray-900"
                }`}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        {scrollHint.right && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-20 w-8 bg-gradient-to-l from-[#f5f6fa]/95 to-transparent"
          />
        )}
      </div>
    </header>
  );
}
