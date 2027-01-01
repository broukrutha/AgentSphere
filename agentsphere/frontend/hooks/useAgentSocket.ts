"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ConnectionStatus, LogEntry } from "@/lib/types";
import { agentLabel } from "@/lib/agents";
import { emptySession, sessionReducer, type Message } from "@/lib/session";
import { toast } from "@/lib/toast";

const WS_BASE_URL = process.env.NEXT_PUBLIC_WS_URL || "ws://localhost:8000";
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

const MAX_RECONNECT_ATTEMPTS = 5;
// A long session logs thousands of events; the panel only needs the recent ones.
const MAX_LOGS = 500;

// One entry in NODE_UPDATE.tool_calls (run_with_tools in backend core/common.py).
interface ToolCallInfo {
  tool: string;
  arguments?: unknown;
  status: string; // "ok" | "error" | "denied"
  ms?: number;
}

type Level = LogEntry["level"];

/** What a message from the socket puts in the log. */
function logLines(data: Message): [string, Level][] {
  const label = typeof data.label === "string" ? data.label : "";
  const status = data.status;
  if (data.type === "RUN_STATUS") {
    if (status === "cancelled") return [["Run stopped.", "info"]];
    return (status === "idle" || status === "busy") && data.message ? [[String(data.message), "info"]] : [];
  }
  if (data.type === "NODE_ACTIVITY") {
    const line = `${agentLabel(String(data.node ?? ""))}: ${label}`;
    if (data.phase === "search") return status === "error" ? [[line, "error"]] : status === "done" ? [[line, "success"]] : [];
    return ["fallback", "retry", "notice", "plan", "write", "model"].includes(String(data.phase)) ? [[line, "info"]] : [];
  }
  if (data.type !== "NODE_UPDATE") return [];
  const lines: [string, Level][] = [];
  if (data.log) lines.push([String(data.log), status === "error" ? "error" : status === "completed" ? "success" : "info"]);
  for (const call of (Array.isArray(data.tool_calls) ? data.tool_calls : []) as ToolCallInfo[]) {
    const args = JSON.stringify(call.arguments ?? {});
    lines.push([
      `Tool ${call.tool} [${call.status}] ${call.ms ?? 0}ms ${args.length > 160 ? args.slice(0, 160) + "…" : args}`,
      call.status === "ok" ? "success" : call.status === "denied" ? "info" : "error",
    ]);
  }
  return lines;
}

/** Live state of one workspace. Idle while workspaceId is still "". */
export function useAgentSocket(workspaceId: string) {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [session, dispatch] = useReducer(sessionReducer, emptySession);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  // Which workspace the state below belongs to: right after switching, it is
  // still the last one's.
  const [loadedId, setLoadedId] = useState("");
  const stateLoaded = workspaceId !== "" && loadedId === workspaceId;

  const socketRef = useRef<WebSocket | null>(null);
  const pending = useRef<{ id: string; accepted: () => void } | null>(null);
  // Retry an exhausted connection without reloading the workspace or losing the draft.
  const [retry, reconnect] = useReducer((attempt: number) => attempt + 1, 0);

  const addLog = useCallback((message: string, level: Level = "info") => {
    const entry: LogEntry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toLocaleTimeString([], { hour12: false }),
      level,
      message,
    };
    setLogs((prev) => [...prev, entry].slice(-MAX_LOGS));
  }, []);

  // Load the checkpoint before opening the live socket so a direct route
  // renders its persisted graph immediately rather than waiting for the
  // WebSocket handshake to deliver the same payload.
  useEffect(() => {
    let isMounted = true;
    setLogs([]);
    dispatch({ type: "CLEAR" });
    setLoadedId("");
    if (!workspaceId) return;
    const controller = new AbortController();
    // A stalled REST request must not prevent the socket from connecting.
    const timeout = setTimeout(() => controller.abort(), 10_000);
    fetch(`${API_BASE_URL}/workspace/${encodeURIComponent(workspaceId)}/state`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(detail || `State request failed with HTTP ${response.status}`);
        }
        return response.json();
      })
      .then((data) => {
        if (!isMounted) return;
        dispatch({ ...data, type: "REHYDRATE_STATE" });
        if (data.timeline?.length) addLog("Loaded the last saved run.", "success");
      })
      .catch((error) => {
        if (!isMounted) return;
        console.error("Failed to load workspace state:", error);
        addLog(`Failed to load workspace state: ${error instanceof Error ? error.message : String(error)}`, "error");
      })
      .finally(() => {
        clearTimeout(timeout);
        if (isMounted) setLoadedId(workspaceId);
      });

    return () => {
      isMounted = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [workspaceId, addLog]);

  // Initialize and maintain the WebSocket connection, reconnecting with
  // exponential backoff (up to MAX_RECONNECT_ATTEMPTS) if the backend restarts
  // or the network drops. Each successful (re)connect gets a fresh
  // REHYDRATE_STATE from the server, so the UI catches up automatically.
  useEffect(() => {
    if (!stateLoaded) return;
    let isMounted = true;
    let attempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const handleMessage = (event: MessageEvent) => {
      if (!isMounted) return;
      let data: Message;
      try {
        data = JSON.parse(event.data);
      } catch (err) {
        console.error("Failed to parse websocket message:", err);
        return;
      }
      // Ready once the server has said where things stand: a prompt sent
      // before that would be shown, then replaced by the saved state.
      attempts = 0;
      setConnectionStatus("connected");
      if (data.type === "PROMPT_ACCEPTED") {
        const request = pending.current;
        if (request && request.id === data.request_id) {
          pending.current = null;
          request.accepted();
        }
        return;
      }
      // A refusal or a run ending without a receipt (e.g. an older server)
      // must leave the editor usable and the unconfirmed text recoverable.
      if (data.type === "RUN_STATUS" && data.status !== "running" && data.status !== "paused") {
        pending.current = null;
      }
      dispatch(data);
      for (const [line, level] of logLines(data)) addLog(line, level);
      if (data.type === "RUN_STATUS" && data.status === "busy") toast(String(data.message));
    };

    const connect = () => {
      if (!isMounted) return;
      const ws = new WebSocket(`${WS_BASE_URL}/ws/${encodeURIComponent(workspaceId)}`);
      socketRef.current = ws;
      setConnectionStatus("connecting");

      ws.onopen = () => {
        if (!isMounted) return;
        addLog("Connected to the workspace.", "info");
      };

      ws.onmessage = handleMessage;

      // onclose always follows onerror, so reconnect logic lives there.
      ws.onerror = () => {
        if (!isMounted) return;
        addLog("The connection to the backend failed.", "error");
      };

      ws.onclose = () => {
        if (!isMounted || socketRef.current !== ws) return;
        pending.current = null;
        dispatch({ type: "DISCONNECTED" });
        if (attempts < MAX_RECONNECT_ATTEMPTS) {
          attempts += 1;
          const delay = Math.min(1000 * 2 ** (attempts - 1), 10_000);
          setConnectionStatus("connecting");
          addLog(
            `Disconnected from backend. Reconnecting in ${delay / 1000}s (attempt ${attempts}/${MAX_RECONNECT_ATTEMPTS})…`,
            "error"
          );
          reconnectTimer = setTimeout(connect, delay);
        } else {
          setConnectionStatus("disconnected");
          addLog("Disconnected from the backend.", "error");
        }
      };
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      pending.current = null;
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [workspaceId, addLog, stateLoaded, retry]);

  /** False when it could not be sent; `lost` says what that means. */
  const send = useCallback((message: Record<string, unknown>, lost: string): boolean => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
      return true;
    }
    const waiting = socket?.readyState === WebSocket.CONNECTING;
    toast(waiting ? "Still connecting to the workspace. Try again in a moment." : `Not connected to the backend, so ${lost}.`, waiting ? "info" : "error");
    return false;
  }, []);

  const sendAction = useCallback(
    (action: "approve" | "deny" | "retry"): boolean => {
      if (!send({ action, approval_id: action === "retry" ? undefined : session.approvalId }, action === "retry" ? "the step was not started again" : "your answer was not sent")) return false;
      addLog({ approve: "Approval sent. Resuming workflow…", deny: "Denial sent. Skipping the pending agent…", retry: "Trying the failed step again…" }[action]);
      return true;
    },
    [send, addLog, session.approvalId]
  );

  const sendCancel = useCallback(() => {
    if (send({ action: "cancel" }, "the run was not stopped")) addLog("Stopping the run…");
  }, [send, addLog]);

  /** False when the run could not be started. */
  const sendPrompt = useCallback(
    (prompt: string, fileContext: string, rerunTarget: string | undefined, accepted: () => void): boolean => {
      if (pending.current) return false;
      const mode = rerunTarget ? "modifier" : "creator";
      const id = crypto.randomUUID();
      if (!send({ prompt, file_context: fileContext, explicit_context: true, mode, rerun_target: rerunTarget ?? "", request_id: id }, "the run was not started")) return false;
      pending.current = { id, accepted };
      dispatch({ type: "SEND", prompt, mode });
      addLog(`Initiated workflow: "${prompt.slice(0, 50)}${prompt.length > 50 ? "..." : ""}"`);
      return true;
    },
    [send, addLog]
  );

  // React effects run after the first render with a new id. Never expose the
  // previous workspace's result, even during that one render.
  return { connectionStatus, reconnect, session: stateLoaded ? session : emptySession, logs: stateLoaded ? logs : [], sendPrompt, sendAction, sendCancel, stateLoaded };
}
