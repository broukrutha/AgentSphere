"use client";

import { useEffect, useState } from "react";
import { parseHealth, type LlmHealth } from "@/lib/health";

/** Which model providers the backend has keys for; refreshed on reconnect. */
export function useLlmHealth(refreshKey: unknown): LlmHealth | null {
  const [health, setHealth] = useState<LlmHealth | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const base = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
    fetch(`${base}/health`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => setHealth(parseHealth(body)))
      .catch(() => {
        /* backend down: the connection badge already says so */
      });
    return () => controller.abort();
  }, [refreshKey]);
  return health;
}
