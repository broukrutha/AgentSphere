"use client";

import { ChevronDown, RefreshCcw, Search, Settings, Sparkles, Radio } from "lucide-react";
import { useRouter } from "next/navigation";
import type { ConnectionStatus } from "@/lib/types";
import type { LlmHealth } from "@/lib/health";
import AnimatedNumber from "@/components/AnimatedNumber";

interface TopNavProps {
  workspaceId: string;
  connectionStatus: ConnectionStatus;
  // NEW (all optional — purely presentational, safe to omit):
  workspaceName?: string; // falls back to workspaceId if not supplied
  workspaceVersion?: string;
  activeAgentCount?: number; // e.g. count of agentTimeline entries with status "running"
  tokens?: number | null; // reuses the same `tokens` value useAgentSocket already returns
  health?: LlmHealth | null; // which model providers have a key (from /health)
}

const STATUS_COPY: Record<ConnectionStatus, { label: string; dotClass: string }> = {
  connected: { label: "Connected", dotClass: "bg-status-stable animate-pulse-dot" },
  connecting: { label: "Connecting", dotClass: "bg-status-pending" },
  disconnected: { label: "Disconnected", dotClass: "bg-status-error" },
};

function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

export default function TopNav({
  workspaceId,
  connectionStatus,
  workspaceName,
  workspaceVersion,
  activeAgentCount,
  tokens,
  health,
}: TopNavProps) {
  const router = useRouter();
  const status = STATUS_COPY[connectionStatus];

  return (
    <header className="glass-panel flex h-14 w-full items-center gap-2 px-3 sm:gap-4 sm:px-4 md:px-5">
      {/* Logo mark */}
      <div className="flex shrink-0 items-center gap-2.5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
          <Sparkles size={15} className="text-white" />
        </div>
        <div className="hidden leading-tight sm:block">
          <div className="bg-gradient-to-r from-accent-soft to-accent bg-clip-text text-[14px] font-semibold tracking-tight text-transparent">
            AgentSphere
          </div>
          <div className="text-[10px] text-gray-500">Explainable AI workspace</div>
        </div>
      </div>

      {/* Workspace switcher */}
      <button onClick={() => router.push("/workspaces")} className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] text-gray-700 transition-colors hover:border-accent/40 hover:text-gray-800 md:shrink-0">
        <span className="hidden text-gray-500 sm:inline">Workspace</span>
        <span className="truncate font-medium text-gray-800">{workspaceName ?? workspaceId}</span>
        {workspaceVersion && (
          <span className="rounded border border-border bg-panel px-1 font-mono text-[10px] text-gray-500">
            {workspaceVersion}
          </span>
        )}
        <ChevronDown size={13} className="text-gray-500" />
      </button>

      {/* Search */}
      <div className="hidden min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-gray-500 md:flex">
        <Search size={13} className="shrink-0" />
        <input
          type="text"
          placeholder="Search operations, agents, traces…"
          className="w-full min-w-0 bg-transparent text-[12.5px] text-gray-700 placeholder-gray-600 outline-none"
        />
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-gray-500 sm:gap-4">
        <div className="hidden items-center gap-1.5 lg:flex">
          <span className="h-1.5 w-1.5 rounded-full bg-status-stable" />
          <AnimatedNumber value={activeAgentCount ?? 0} className="font-mono text-gray-700" />
          <span>active</span>
        </div>

        {health && health.providers.length > 0 && (
          <div className="hidden items-center gap-1 xl:flex" aria-label="Model providers">
            {health.providers.map((p) => (
              <span
                key={p.id}
                title={
                  p.configured
                    ? `${p.name} ready · ${p.strong?.split(":").pop() ?? ""}`
                    : `${p.name} off: add ${p.keyEnv} to backend/.env`
                }
                className={`provider-badge ${
                  p.configured ? `provider-badge--${p.id}` : "provider-badge--other opacity-60"
                }`}
              >
                {p.name}
              </span>
            ))}
          </div>
        )}

        <div className="hidden items-center gap-1.5 sm:flex">
          <AnimatedNumber value={tokens ?? 0} format={formatTokens} className="font-mono text-gray-700" />
          <span>tok</span>
        </div>

        <div
          role="status"
          title={status.label}
          className="flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-1 sm:px-2.5"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${status.dotClass}`} />
          <Radio size={11} className="hidden text-gray-500 sm:block" />
          <span className="sr-only text-[11px] text-gray-700 sm:not-sr-only">{status.label}</span>
        </div>

        <div className="hidden items-center gap-1 sm:flex">
          <button
            aria-label="Refresh"
            title="Reload workspace state"
            onClick={() => window.location.reload()}
            className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-card hover:text-gray-700"
          >
            <RefreshCcw size={14} />
          </button>
          <button
            aria-label="Settings"
            title="Agent settings"
            onClick={() => router.push("/agents")}
            className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-card hover:text-gray-700"
          >
            <Settings size={14} />
          </button>
        </div>

        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-accent-soft to-accent-dim text-[11px] font-semibold text-white">
          U
        </div>
      </div>
    </header>
  );
}