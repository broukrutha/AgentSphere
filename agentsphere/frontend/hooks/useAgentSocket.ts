"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, errorText, promptForApiKey, workspaceSocketUrl, wsProtocols } from "@/lib/api";
import {
  addSpecialistResult,
  appendLog,
  applyNodeUpdate,
  CLOSE_UNAUTHORIZED,
  getAgentKind,
  isConnectableWorkspaceId,
  noticeLevel,
  parseApprovals,
  reconnectDelay,
  resultsFromValues,
  shouldReconnect,
  timelineFromRehydrate,
  toolCallLog,
  type ToolCallInfo,
} from "@/lib/socketProtocol";
import type {
  AgentTimelineNode,
  ConnectionStatus,
  ExecutionPlan,
  LogEntry,
  NodeStatus,
  PendingApproval,
  RunStatus,
  SpecialistResult,
} from "@/lib/types";

type Json = Record<string, unknown>;

let logCounter = 0;

function makeLog(message: string, level: LogEntry["level"]): LogEntry {
  logCounter += 1;
  return {
    id: `log_${Date.now()}_${logCounter}`,
    timestamp: new Date().toLocaleTimeString([], { hour12: false }),
    level,
    message,
  };
}

export function useAgentSocket(workspaceId: string) {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [agentTimeline, setAgentTimeline] = useState<AgentTimelineNode[]>([]);
  const [specialistResults, setSpecialistResults] = useState<SpecialistResult[]>([]);
  const [finalArtifact, setFinalArtifact] = useState<string>("");
  const [previousDrafts, setPreviousDrafts] = useState<string[]>([]);
  const [isFinalReady, setIsFinalReady] = useState<boolean>(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [tokens, setTokens] = useState<number | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [runStatus, setRunStatus] = useState<RunStatus>("idle");
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [executionPlan, setExecutionPlan] = useState<ExecutionPlan>([]);
  const [stateLoaded, setStateLoaded] = useState(false);
  // Bumped to force a fresh connection (e.g. after the user enters an API key).
  const [connectNonce, setConnectNonce] = useState(0);

  const socketRef = useRef<WebSocket | null>(null);
  const finalArtifactRef = useRef("");

  useEffect(() => {
    finalArtifactRef.current = finalArtifact;
  }, [finalArtifact]);

  const addLog = useCallback((message: string, level: LogEntry["level"] = "info") => {
    setLogs((prev) => appendLog(prev, makeLog(message, level)));
  }, []);

  const applyRehydratedState = useCallback(
    (data: Json) => {
      const values = (data.values ?? {}) as Json;
      if (Array.isArray(values.execution_plan)) setExecutionPlan(values.execution_plan as ExecutionPlan);

      const approvals = parseApprovals(data.pending_approvals);
      setPendingApprovals(approvals);
      setRunStatus((current) =>
        approvals.length > 0 ? "awaiting_approval" : current === "awaiting_approval" ? "idle" : current
      );

      setFinalArtifact(typeof values.final_artifact === "string" ? values.final_artifact : "");
      setIsFinalReady(Boolean(values.final_artifact));
      setTokens(typeof values.tokens === "number" ? values.tokens : null);
      setLatencyMs(typeof values.latency_ms === "number" ? values.latency_ms : null);
      setSpecialistResults(resultsFromValues(values.specialist_name, values.specialist_output));
      setAgentTimeline(timelineFromRehydrate(data.timeline));
    },
    []
  );

  // Load the checkpoint over HTTP first so a direct route renders its
  // persisted graph before the WebSocket handshake completes.
  useEffect(() => {
    let active = true;
    setAgentTimeline([]);
    setSpecialistResults([]);
    setFinalArtifact("");
    setPreviousDrafts([]);
    setIsFinalReady(false);
    setTokens(null);
    setLatencyMs(null);
    setPendingApprovals([]);
    setExecutionPlan([]);
    setRunStatus("idle");
    setLogs([]);
    setStateLoaded(false);

    if (!isConnectableWorkspaceId(workspaceId)) {
      // The page is still choosing a workspace id; nothing to load yet.
      setConnectionStatus("connecting");
      return () => {
        active = false;
      };
    }

    apiFetch(`/workspace/${encodeURIComponent(workspaceId)}/state`)
      .then(async (response) => {
        if (response.status === 401) {
          throw new Error("The backend requires an API key.");
        }
        if (!response.ok) throw new Error(await errorText(response));
        return (await response.json()) as Json;
      })
      .then((data) => {
        if (!active) return;
        applyRehydratedState(data);
        addLog("Loaded the saved workspace state.", "success");
      })
      .catch((error: unknown) => {
        if (!active) return;
        const message = error instanceof Error ? error.message : String(error);
        addLog(`Could not load the saved workspace state: ${message}`, "error");
      })
      .finally(() => {
        if (active) setStateLoaded(true);
      });

    return () => {
      active = false;
    };
  }, [workspaceId, addLog, applyRehydratedState]);

  const handleNodeUpdate = useCallback(
    (data: Json) => {
      const node = typeof data.node === "string" ? data.node : "orchestrator";
      const status = (data.status as NodeStatus) ?? "running";
      const livePlan = data.execution_plan ?? data.execution_queue;
      if (Array.isArray(livePlan)) setExecutionPlan(livePlan as ExecutionPlan);

      if (typeof data.log === "string" && data.log) {
        addLog(data.log, status === "error" ? "error" : status === "completed" ? "success" : "info");
      }
      if (Array.isArray(data.tool_calls)) {
        for (const call of data.tool_calls as ToolCallInfo[]) {
          const { message, level } = toolCallLog(call);
          addLog(message, level);
        }
      }

      if (status === "completed" || status === "error" || status === "running") {
        setPendingApprovals((prev) => prev.filter((a) => a.node !== node));
      }
      // Also covers runs started from another tab on the same workspace.
      if (status === "running") setRunStatus("running");

      setAgentTimeline((prev) =>
        applyNodeUpdate(prev, {
          node,
          status,
          owner: typeof data.owner === "string" ? data.owner : undefined,
          depth: typeof data.depth === "number" ? data.depth : undefined,
        })
      );

      const artifact = typeof data.artifact === "string" ? data.artifact : "";
      if (getAgentKind(node) === "specialist" && status === "completed" && artifact) {
        setSpecialistResults((prev) => addSpecialistResult(prev, node, artifact));
      }

      if (node === "merger" && status === "completed") {
        setFinalArtifact(artifact);
        setIsFinalReady(true);
        if (typeof data.tokens === "number") setTokens(data.tokens);
        if (typeof data.latency_ms === "number") setLatencyMs(data.latency_ms);
        // The merger message carries the whole run's outputs; it is the
        // authoritative list (live tabs can miss outputs replayed on resume).
        const results = resultsFromValues(data.specialist_name, data.specialist_output);
        if (results.length > 0) setSpecialistResults(results);
      }
    },
    [addLog]
  );

  const handleMessage = useCallback(
    (data: Json) => {
      switch (data.type) {
        case "REHYDRATE_STATE":
          applyRehydratedState(data);
          return;
        case "NODE_UPDATE":
          handleNodeUpdate(data);
          return;
        case "APPROVAL_REQUIRED": {
          const approvals = parseApprovals(data.approvals);
          setPendingApprovals(approvals);
          if (approvals.length > 0) setRunStatus("awaiting_approval");
          return;
        }
        case "RUN_FINISHED": {
          const status = (typeof data.status === "string" ? data.status : "completed") as RunStatus;
          setRunStatus((current) => (status === "rejected" && current !== "running" ? current : status));
          if (status === "failed" && typeof data.error === "string") {
            addLog(`Run failed: ${data.error}`, "error");
          } else if (status === "cancelled") {
            addLog("Run cancelled.", "warning");
          }
          if (status !== "awaiting_approval") setPendingApprovals([]);
          return;
        }
        case "NOTICE":
          if (typeof data.message === "string") addLog(data.message, noticeLevel(data.level));
          return;
        default:
          return;
      }
    },
    [addLog, applyRehydratedState, handleNodeUpdate]
  );

  // Live connection with automatic reconnect (exponential backoff + jitter).
  useEffect(() => {
    if (!stateLoaded || !isConnectableWorkspaceId(workspaceId)) return;

    let disposed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let socket: WebSocket | null = null;

    const connect = () => {
      if (disposed) return;
      setConnectionStatus("connecting");
      socket = new WebSocket(workspaceSocketUrl(workspaceId), wsProtocols());
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setConnectionStatus("connected");
        addLog(`Connected to workspace ${workspaceId}.`, "info");
      };

      socket.onmessage = (event: MessageEvent) => {
        if (disposed) return;
        try {
          const parsed: unknown = JSON.parse(String(event.data));
          if (parsed && typeof parsed === "object") handleMessage(parsed as Json);
        } catch {
          addLog("Received a malformed message from the backend.", "error");
        }
      };

      socket.onclose = (event: CloseEvent) => {
        if (socketRef.current === socket) socketRef.current = null;
        if (disposed) return;
        if (event.code === CLOSE_UNAUTHORIZED) {
          setConnectionStatus("unauthorized");
          addLog("The backend rejected the connection: an API key is required.", "error");
          if (promptForApiKey()) setConnectNonce((n) => n + 1);
          return;
        }
        if (!shouldReconnect(event.code)) {
          setConnectionStatus("disconnected");
          addLog(`Connection closed by the backend (${event.reason || event.code}).`, "error");
          return;
        }
        setConnectionStatus("disconnected");
        const delay = reconnectDelay(attempt);
        attempt += 1;
        addLog(`Disconnected. Reconnecting in ${Math.round(delay / 100) / 10}s…`, "warning");
        retryTimer = setTimeout(connect, delay);
      };

      // onclose always follows onerror and handles reconnection.
      socket.onerror = () => undefined;
    };

    connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000, "workspace closed");
      socketRef.current = null;
    };
  }, [workspaceId, stateLoaded, connectNonce, addLog, handleMessage]);

  const send = useCallback(
    (payload: Json, what: string): boolean => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        addLog(`Cannot ${what}: not connected to the backend yet.`, "error");
        return false;
      }
      socket.send(JSON.stringify(payload));
      return true;
    },
    [addLog]
  );

  /** Approve or deny. With `node`, only that node's pending request is
   * answered; otherwise every open request gets the same decision. */
  const sendAction = useCallback(
    (action: "approve" | "deny", node?: string) => {
      const target = node ? pendingApprovals.find((a) => a.node === node) : undefined;
      if (node && !target) {
        addLog(`No pending approval for ${node}.`, "warning");
        return;
      }
      const payload: Json = { action };
      if (target) payload.interrupt_id = target.interrupt_id;
      if (!send(payload, "send the decision")) return;
      setRunStatus("running");
      setPendingApprovals((prev) => (target ? prev.filter((a) => a !== target) : []));
    },
    [addLog, pendingApprovals, send]
  );

  const cancelRun = useCallback(() => {
    if (send({ action: "cancel" }, "cancel the run")) addLog("Cancelling the run…", "warning");
  }, [addLog, send]);

  const sendPrompt = useCallback(
    (prompt: string, fileContext: string = "", mode: "creator" | "modifier" = "creator", rerunTarget: string = "") => {
      const sent = send(
        { type: "run", prompt, file_context: fileContext, mode, rerun_target: rerunTarget },
        "start the run"
      );
      if (!sent) return;

      setRunStatus("running");
      setIsFinalReady(false);
      if (mode === "creator") {
        setFinalArtifact("");
        setSpecialistResults([]);
        setTokens(null);
        setLatencyMs(null);
        setAgentTimeline([
          { id: "orchestrator", label: "Orchestrator", kind: "orchestrator", status: "pending", depth: 0 },
        ]);
      } else {
        const previous = finalArtifactRef.current;
        if (previous.trim()) setPreviousDrafts((prev) => [...prev, previous]);
        // Replace the orchestrator entry in place: a duplicate id would make
        // later updates land on the stale node.
        setAgentTimeline((prev) => {
          const updated: AgentTimelineNode = {
            id: "orchestrator",
            label: "Orchestrator (Editing)",
            kind: "orchestrator",
            status: "pending",
            depth: 0,
          };
          const index = prev.findIndex((item) => item.id === "orchestrator");
          if (index < 0) return [...prev, updated];
          const next = [...prev];
          next[index] = updated;
          return next;
        });
      }
      addLog(`Started workflow: "${prompt.slice(0, 50)}${prompt.length > 50 ? "…" : ""}"`);
    },
    [addLog, send]
  );

  const pendingApprovalNodes = Array.from(new Set(pendingApprovals.map((a) => a.node)));
  const isRunning = runStatus === "running" || runStatus === "awaiting_approval";

  return {
    connectionStatus,
    agentTimeline,
    specialistResults,
    finalArtifact,
    previousDrafts,
    isFinalReady,
    logs,
    tokens,
    latencyMs,
    isRunning,
    runStatus,
    pendingApprovalNodes,
    pendingApprovals,
    executionPlan,
    sendPrompt,
    sendAction,
    cancelRun,
  };
}
