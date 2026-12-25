"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronUp, Terminal } from "lucide-react";
import type { LogEntry } from "@/lib/types";

const TONE: Record<LogEntry["level"], string> = {
  info: "text-ink-soft",
  success: "text-status-stable-fg",
  error: "text-status-error-fg",
};

/** Everything the backend reported, folded down to its latest line. */
export default function EventTerminal({ logs }: { logs: LogEntry[] }) {
  const [open, setOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const latest = logs[logs.length - 1];

  useEffect(() => {
    const box = scrollRef.current;
    if (open && box) box.scrollTop = box.scrollHeight;
  }, [logs, open]);

  return (
    <section aria-label="System events" className="shrink-0 overflow-hidden border-t border-line">
      <button
        type="button"
        onClick={() => setOpen((now) => !now)}
        aria-expanded={open}
        className="flex h-10 w-full items-center gap-2 px-3.5 text-left transition-colors hover:bg-surface-raised focus-visible:!outline-offset-[-2px]"
      >
        <Terminal size={13} className="shrink-0 text-ink-muted" aria-hidden />
        <span className="shrink-0 text-xs font-medium text-ink-soft">System events</span>
        <span className={`min-w-0 flex-1 truncate font-mono text-meta ${latest && !open ? TONE[latest.level] : "text-ink-muted"}`}>
          {open ? "" : latest?.message ?? "Nothing yet"}
        </span>
        <span className="shrink-0 font-mono text-meta tabular-nums text-ink-muted" title={`${logs.length} events`}>
          {logs.length}
        </span>
        <ChevronUp size={14} aria-hidden className={`shrink-0 text-ink-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          ref={scrollRef}
          role="log"
          aria-label="Events"
          tabIndex={0}
          className="h-44 overflow-y-auto border-t border-line bg-surface-sunken px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed focus-visible:!outline-offset-[-2px]"
        >
          {logs.length === 0 && <p className="text-ink-muted">Run a workflow to see its events here.</p>}
          {logs.map((log) => (
            <div key={log.id} className="flex gap-2.5">
              <span className="shrink-0 text-ink-muted">{log.timestamp}</span>
              <span className={`min-w-0 break-words ${TONE[log.level]}`}>{log.message}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
