"use client";

import { useEffect, useRef } from "react";
import { Terminal } from "lucide-react";
import type { LogEntry } from "@/lib/types";

const LEVEL_CLASS: Record<LogEntry["level"], string> = {
  info: "text-gray-500",
  success: "text-status-stable",
  error: "text-status-error",
};

export default function EventTerminal({ logs }: { logs: LogEntry[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [logs]);

  return (
    <div className="flex h-[130px] shrink-0 flex-col rounded-xl border border-white/40 bg-white/15 backdrop-blur-md">
      <div className="flex items-center justify-between border-b border-white/35 px-3 py-1.5">
        <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-gray-500">
          <Terminal size={12} />
          System Events &amp; Traces
        </div>
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1 text-[10px] text-status-stable">
            <span className="h-1.5 w-1.5 rounded-full bg-status-stable animate-pulse-dot" />
            Live
          </span>
          <span className="text-[10px] text-gray-500">{logs.length} recorded</span>
        </div>
      </div>
      <div
        ref={scrollRef}
        role="log"
        aria-label="System events and traces"
        tabIndex={0}
        className="flex-1 overflow-y-auto px-3 py-2 font-mono text-xs leading-relaxed focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
      >
        {logs.length === 0 && (
          <p className="text-gray-500">Awaiting first workflow run…</p>
        )}
        {logs.map((log) => (
          <div key={log.id} className="animate-fade-in flex gap-2">
            <span className="shrink-0 text-gray-500">{log.timestamp}</span>
            <span className={LEVEL_CLASS[log.level]}>{log.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}