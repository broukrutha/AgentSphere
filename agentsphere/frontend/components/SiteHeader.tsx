"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Menu, Search, X } from "lucide-react";
import Logo from "@/components/Logo";
import ThemeToggle from "@/components/ThemeToggle";
import { EASE, gsap, prefersReducedMotion } from "@/lib/motion";
import { openPalette } from "@/lib/palette";

const LINKS = [
  { href: "/", label: "Run" },
  { href: "/agents", label: "Agents" },
  { href: "/workspaces", label: "Workspaces" },
  { href: "/mcp", label: "Tools" },
  { href: "/logs", label: "Logs" },
];

const isCurrent = (href: string, pathname: string) =>
  href === "/" ? pathname === "/" || pathname.startsWith("/workspace/") : pathname === href;

const SLOT = "site-head-slot";

/** Controls a page adds to the header, beside the logo. */
export function HeaderSlot({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById(SLOT)), []);
  return slot && createPortal(children, slot);
}

/** One header for every page; it takes the colour of the field behind it. */
export default function SiteHeader() {
  const pathname = usePathname();
  return (
    <header className="site-head">
      <Link href="/" aria-label="AgentSphere, to the current run" className="head-item head-brand">
        <Logo size={32} />
        <span className="max-md:hidden">AgentSphere</span>
      </Link>
      <div id={SLOT} className="flex min-w-0 flex-1 items-center gap-1" />

      <nav aria-label="Main" className="head-nav flex items-center gap-1 max-[1000px]:hidden">
        {LINKS.map(({ href, label }) => (
          <Link key={href} href={href} aria-current={isCurrent(href, pathname) ? "page" : undefined} className="head-item head-link">
            {label}
          </Link>
        ))}
      </nav>
      <button
        type="button"
        onClick={openPalette}
        aria-haspopup="dialog"
        aria-keyshortcuts="Meta+K Control+K"
        title="Search or jump to (Ctrl K)"
        className="head-item head-search"
      >
        <Search size={18} aria-hidden />
        <span className="sr-only">Search or jump to</span>
        <kbd className="max-xl:hidden">Ctrl K</kbd>
      </button>
      <ThemeToggle className="head-item max-sm:hidden" />
      <MobileMenu pathname={pathname} />
    </header>
  );
}

function MobileMenu({ pathname }: { pathname: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const open = () => {
    const el = dialog.current!;
    el.showModal();
    if (prefersReducedMotion()) return;
    // It grows out of its own button, like every other change of scene.
    const box = button.current!.getBoundingClientRect();
    const at = `${box.left + box.width / 2}px ${box.top + box.height / 2}px`;
    gsap.fromTo(el, { clipPath: `circle(0% at ${at})` }, { clipPath: `circle(150% at ${at})`, duration: 0.7, ease: "power3.inOut", clearProps: "clipPath" });
    gsap.fromTo(el.querySelectorAll(".menu-link span"), { yPercent: 115 }, { yPercent: 0, duration: 0.8, stagger: 0.05, delay: 0.2, ease: EASE.out });
  };
  const close = () => dialog.current?.close();
  // Back and forward also change the page.
  useEffect(close, [pathname]);

  return (
    <>
      <button ref={button} type="button" onClick={open} aria-haspopup="dialog" aria-label="Menu" className="head-item min-[1001px]:hidden">
        <Menu size={22} strokeWidth={2.2} aria-hidden />
      </button>
      <dialog
        ref={dialog}
        aria-label="Menu"
        className="on-field fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-y-auto bg-[var(--night)] px-[var(--gut)] pb-8 text-white backdrop:bg-transparent"
      >
        <div className="flex h-[var(--head)] items-center justify-end">
          <ThemeToggle className="head-item sm:hidden" />
          <button type="button" onClick={close} aria-label="Close menu" className="head-item">
            <X size={24} aria-hidden />
          </button>
        </div>
        <nav aria-label="All pages" className="pt-4">
          {LINKS.map(({ href, label }) => {
            const current = isCurrent(href, pathname);
            return (
              <Link
                key={href}
                href={href}
                onClick={close}
                aria-current={current ? "page" : undefined}
                className={`menu-link overflow-hidden ${current ? "text-[var(--coral)]" : ""}`}
              >
                <span className="block">{label}</span>
              </Link>
            );
          })}
        </nav>
      </dialog>
    </>
  );
}
