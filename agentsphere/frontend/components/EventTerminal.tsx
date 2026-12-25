"use client";

import { useEffect, useRef } from "react";
import { Terminal } from "lucide-react";
import type { ConnectionStatus, LogEntry } from "@/lib/types";

const LEVEL_CLASS: Record<LogEntry["level"], string> = {
  info: "text-gray-700",
  success: "text-[#047857]",
  error: "text-[#b91c1c]",
};

const CONNECTION_BADGE: Record<ConnectionStatus, { label: string; textClass: string; dotClass: string }> = {
  connected: { label: "Live", textClass: "text-[#047857]", dotClass: "bg-emerald-600 animate-pulse-dot" },
  connecting: { label: "Connecting", textClass: "text-[#92400e]", dotClass: "bg-amber-600" },
  disconnected: { label: "Disconnected", textClass: "text-[#b91c1c]", dotClass: "bg-red-600" },
};

export default function EventTerminal({
  logs,
  connectionStatus = "disconnected",
}: {
  logs: LogEntry[];
  connectionStatus?: ConnectionStatus;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const badge = CONNECTION_BADGE[connectionStatus];

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/35 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-gray-600">
          <Terminal size={12} aria-hidden="true" className="shrink-0" />
          <span className="truncate">System Events &amp; Traces</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className={`flex items-center gap-1 text-[10px] font-medium ${badge.textClass}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} aria-hidden="true" />
            {badge.label}
          </span>
          <span className="text-[10px] tabular-nums text-gray-600">{logs.length} recorded</span>
        </div>
      </div>
      <div
        ref={scrollRef}
        role="log"
        aria-label="System events and traces"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2 font-mono text-xs leading-relaxed focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
      >
        {logs.length === 0 && (
          <p className="text-gray-600">Awaiting first workflow run…</p>
        )}
        {logs.map((log) => (
          <div key={log.id} className="animate-fade-in flex min-w-0 gap-2">
            <span className="shrink-0 tabular-nums text-gray-600">{log.timestamp}</span>
            <span className={`min-w-0 break-words ${LEVEL_CLASS[log.level]}`}>{log.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}