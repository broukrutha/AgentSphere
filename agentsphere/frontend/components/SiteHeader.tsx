"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { Activity, Blocks, Check, Folders, Menu, Search, SquareTerminal, Users, X } from "lucide-react";
import Logo from "@/components/Logo";
import ThemeToggle from "@/components/ThemeToggle";
import { openPalette } from "@/lib/palette";

const LINKS = [
  { href: "/", label: "Run", icon: SquareTerminal },
  { href: "/workspaces", label: "Workspaces", icon: Folders },
  { href: "/agents", label: "Agents", icon: Users },
  { href: "/mcp", label: "Tools", icon: Blocks },
  { href: "/logs", label: "Logs", icon: Activity },
];

function Pages({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className={onNavigate ? "mobile-links" : "head-nav"}>
      {LINKS.map(({ href, label, icon: Icon }) => {
        const current = pathname === href || (href === "/" && pathname.startsWith("/workspace/"));
        return (
          <Link key={href} href={href} aria-current={current ? "page" : undefined} onClick={onNavigate}>
            {onNavigate && <Icon size={18} aria-hidden />}
            {label}
            {current && onNavigate && <Check size={16} className="ml-auto" aria-hidden />}
          </Link>
        );
      })}
    </nav>
  );
}

export default function SiteHeader() {
  const menu = useRef<HTMLDialogElement>(null);
  const pathname = usePathname();
  const close = () => menu.current?.close();
  useEffect(close, [pathname]);
  return (
    <header className="site-head">
      <Link href="/" aria-label="AgentSphere, current run" className="head-brand">
        <Logo />
        AgentSphere
      </Link>
      <Pages />
      <div className="head-actions">
        <button type="button" onClick={openPalette} aria-haspopup="dialog"
          aria-keyshortcuts="Meta+K Control+K" title="Search or jump to (Ctrl or ⌘ K)"
          className="head-search">
          <Search size={17} aria-hidden />
          <span className="max-[940px]:sr-only">Search</span> <kbd>Ctrl K</kbd>
        </button>
        <ThemeToggle />
        <button type="button" onClick={() => menu.current?.showModal()} aria-haspopup="dialog" aria-label="Menu" className="icon-btn menu-trigger">
          <Menu size={21} aria-hidden />
        </button>
      </div>
      <dialog ref={menu} aria-label="Navigation" className="mobile-menu" onClick={(event) => {
        if (event.target === menu.current) close();
      }}>
        <div className="flex items-center justify-between px-1 pb-2 pl-3">
          <span className="font-semibold">Menu</span>
          <button type="button" onClick={close} aria-label="Close menu" className="icon-btn">
            <X size={19} aria-hidden />
          </button>
        </div>
        <Pages onNavigate={close} />
      </dialog>
    </header>
  );
}
