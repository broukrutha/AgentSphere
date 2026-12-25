"use client";

import { useEffect, useState } from "react";
import { parseHealth, type LlmHealth } from "@/lib/health";
import { API_BASE_URL, withTimeoutSignal } from "@/lib/workspaceApi";

/** Which model providers the backend has keys for; refreshed on reconnect. */
export function useLlmHealth(refreshKey: unknown): LlmHealth | null {
  const [health, setHealth] = useState<LlmHealth | null>(null);
  useEffect(() => {
    const unmountController = new AbortController();
    const timeout = withTimeoutSignal(unmountController.signal, 10_000);
    fetch(`${API_BASE_URL}/health`, { signal: timeout.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (!unmountController.signal.aborted) {
          setHealth(parseHealth(body));
        }
      })
      .catch(() => {
        // Clear stale health on real network/timeout errors, not unmount aborts.
        if (!unmountController.signal.aborted) {
          setHealth(null);
        }
      })
      .finally(() => {
        timeout.cleanup();
      });
    return () => {
      timeout.cleanup();
      unmountController.abort();
    };
  }, [refreshKey]);
  return health;
}
