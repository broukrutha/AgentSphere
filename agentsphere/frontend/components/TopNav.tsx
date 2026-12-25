"use client";

import { ChevronsUpDown, RefreshCcw, Settings } from "lucide-react";
import Link from "next/link";
import type { ConnectionStatus } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import { UNTITLED } from "@/lib/workspaceApi";
import AnimatedNumber from "@/components/AnimatedNumber";
import { PaletteButton } from "@/components/AppShell";
import Logo from "@/components/Logo";
import ThemeToggle from "@/components/ThemeToggle";

interface TopNavProps {
  connectionStatus: ConnectionStatus;
  workspaceName?: string;
  /** Steps running right now. */
  activeAgentCount: number;
  tokens: number | null;
  health?: LlmHealth | null; // which model providers have a key (from /health)
}

const CONNECTION: Record<ConnectionStatus, { label: string; pill: string }> = {
  connected: { label: "Connected", pill: "status-pill--success" },
  connecting: { label: "Connecting", pill: "status-pill--warning" },
  disconnected: { label: "Offline", pill: "status-pill--error" },
};

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

export default function TopNav({
  connectionStatus,
  workspaceName = UNTITLED,
  activeAgentCount,
  tokens,
  health,
}: TopNavProps) {
  const connection = CONNECTION[connectionStatus];

  return (
    <header className="panel flex h-14 w-full items-center gap-2 px-3 sm:gap-3 md:px-4">
      <Link href="/workspaces" aria-label="AgentSphere: all workspaces" className="rounded-[9px]">
        <Logo wordmark="hidden lg:block" />
      </Link>

      <Link
        href="/workspaces"
        title="Switch workspace"
        className="flex h-9 min-w-0 items-center gap-1.5 rounded-[9px] px-2.5 text-[13px] font-medium text-ink transition-colors hover:bg-surface-sunken md:max-w-[240px]"
      >
        <span className="truncate">{workspaceName}</span>
        <ChevronsUpDown size={14} className="shrink-0 text-ink-muted" aria-hidden />
      </Link>

      <PaletteButton className="ml-auto shrink-0 md:ml-0 md:min-w-0 md:max-w-[420px] md:flex-1 md:shrink" />

      <div className="flex shrink-0 items-center gap-2 text-xs text-ink-muted sm:gap-3 md:ml-auto">
        {health && health.providers.length > 0 && (
          <ul className="hidden items-center gap-1.5 xl:flex" aria-label="Model providers">
            {health.providers.map((p) => (
              <li
                key={p.id}
                title={
                  p.configured
                    ? `${p.name} ready · ${p.strong?.split(":").pop() ?? ""}`
                    : `${p.name} off: add ${p.keyEnv} to backend/.env`
                }
                className={`provider-badge ${p.configured ? `provider-badge--${p.id}` : "provider-badge--other"}`}
              >
                {p.name}
                {!p.configured && " off"}
              </li>
            ))}
          </ul>
        )}

        <div className="hidden items-center gap-3 lg:flex">
          <span title="Agents working right now">
            <AnimatedNumber
              value={activeAgentCount}
              className={`font-mono tabular-nums ${activeAgentCount > 0 ? "font-semibold text-status-running-fg" : "text-ink-soft"}`}
            />{" "}
            active
          </span>
          <span title="Tokens used by this workspace's latest run">
            <AnimatedNumber value={tokens ?? 0} format={formatTokens} className="font-mono tabular-nums text-ink-soft" />{" "}
            tokens
          </span>
        </div>

        <span role="status" title={connection.label} className={`status-pill ${connection.pill} max-sm:px-1.5`}>
          <span className="max-sm:sr-only">{connection.label}</span>
        </span>

        <div className="flex items-center">
          <button
            type="button"
            aria-label="Reload workspace"
            title="Reload workspace"
            onClick={() => window.location.reload()}
            className="icon-btn max-md:hidden"
          >
            <RefreshCcw size={15} aria-hidden />
          </button>
          <Link href="/agents" aria-label="Agent settings" title="Agent settings" className="icon-btn max-md:hidden">
            <Settings size={16} aria-hidden />
          </Link>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
