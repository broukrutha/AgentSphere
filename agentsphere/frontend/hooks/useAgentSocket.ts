"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  AgentTimelineNode,
  ConnectionStatus,
  LogEntry,
  NodeStatus,
  SpecialistResult,
  ExecutionPlan,
  ToolRequest,
} from "@/lib/types";
import { agentLabel } from "@/lib/agents";
import { initialLiveRun, liveReducer } from "@/lib/liveRun";
import { toast } from "@/lib/toast";

const WS_BASE_URL =
  process.env.NEXT_PUBLIC_WS_URL || "ws://localhost:8000";

const MAX_RECONNECT_ATTEMPTS = 5;
// A long session logs thousands of events; the panel only needs the recent ones.
const MAX_LOGS = 500;

// MCP: shape of one entry in NODE_UPDATE.tool_calls (built by run_with_tools
// in core/common.py).
interface ToolCallInfo {
  tool: string;
  arguments?: unknown;
  status: string; // "ok" | "error" | "denied"
  ms?: number;
}

// REHYDRATE_STATE / GET /workspace/{id}/state (backend _workspace_state_payload).
interface RehydratePayload {
  values?: {
    execution_plan?: ExecutionPlan;
    final_artifact?: string;
    tokens?: number;
    latency_ms?: number;
    specialist_name?: string | string[];
    specialist_output?: string | string[];
  } | null;
  timeline?: Array<{
    id: string;
    label?: string;
    kind?: AgentTimelineNode["kind"];
    status?: NodeStatus;
    depth?: number;
    owner?: string;
    gated?: boolean;
    model?: string;
    latency_ms?: number;
    sources?: unknown[];
  }>;
  pending_approval_nodes?: string[];
}

function getAgentKind(nodeName: string): AgentTimelineNode["kind"] {
  if (nodeName === "orchestrator") return "orchestrator";
  if (nodeName === "merger") return "merger";
  return "specialist";
}

/** Live state of one workspace. Idle while workspaceId is still "". */
export function useAgentSocket(workspaceId: string) {
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [agentTimeline, setAgentTimeline] = useState<AgentTimelineNode[]>([]);
  const [specialistResults, setSpecialistResults] = useState<SpecialistResult[]>(
    []
  );
  const [finalArtifact, setFinalArtifact] = useState<string>("");
  const [previousDrafts, setPreviousDrafts] = useState<string[]>([]);
  const [isFinalReady, setIsFinalReady] = useState<boolean>(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [tokens, setTokens] = useState<number | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [pendingApprovalNodes, setPendingApprovalNodes] = useState<string[]>([]);
  const [executionPlan, setExecutionPlan] = useState<ExecutionPlan>([]);
  // Which workspace the state below belongs to: right after switching, it is
  // still the last one's.
  const [loadedId, setLoadedId] = useState("");
  const stateLoaded = workspaceId !== "" && loadedId === workspaceId;
  const [live, dispatchLive] = useReducer(liveReducer, initialLiveRun);

  const socketRef = useRef<WebSocket | null>(null);

  const addLog = useCallback(
    (message: string, level: LogEntry["level"] = "info") => {
      const newEntry: LogEntry = {
        id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString([], { hour12: false }),
        level,
        message,
      };
      setLogs((prev) => [...prev, newEntry].slice(-MAX_LOGS));
    },
    []
  );

  const applyRehydratedState = useCallback(
    (data: RehydratePayload) => {
      const { values, timeline, pending_approval_nodes } = data;
      dispatchLive({ ...data, type: "REHYDRATE_STATE" } as Record<string, unknown>);
      if (Array.isArray(values?.execution_plan)) {
        setExecutionPlan(values.execution_plan);
      }
      const pendingNodes = Array.isArray(pending_approval_nodes)
        ? pending_approval_nodes
        : [];
      setPendingApprovalNodes(pendingNodes);
      if (pendingNodes.length > 0) setIsRunning(true);

      const rehydratedTimeline: AgentTimelineNode[] = Array.isArray(timeline)
        ? timeline.map((node) => ({
            id: node.id,
            label: agentLabel(node.id),
            kind: (node.kind as AgentTimelineNode["kind"]) ?? getAgentKind(node.id),
            status: node.status ?? "completed",
            depth: node.depth,
            owner: node.owner,
            gated: node.gated,
          }))
        : [];

      if (values) {
        if (values.final_artifact) {
          setFinalArtifact(values.final_artifact);
          setIsFinalReady(true);
        }
        if (values.tokens !== undefined) setTokens(values.tokens);
        if (values.latency_ms !== undefined) setLatencyMs(values.latency_ms);

        if (values.specialist_name && values.specialist_output) {
          const names = Array.isArray(values.specialist_name)
            ? values.specialist_name
            : [values.specialist_name];
          const outputs = Array.isArray(values.specialist_output)
            ? values.specialist_output
            : [values.specialist_output];

          setSpecialistResults(
            names.map((name: string, i: number) => ({
              id: name,
              label: agentLabel(name),
              output: outputs[i] || outputs[0] || "",
            }))
          );
        }
      }

      setAgentTimeline(rehydratedTimeline);
    },
    []
  );

  // Load the checkpoint before opening the live socket so a direct route
  // renders its persisted graph immediately rather than waiting for the
  // WebSocket handshake to deliver the same payload.
  useEffect(() => {
    let isMounted = true;
    const API_BASE_URL =
      process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

    setAgentTimeline([]);
    setSpecialistResults([]);
    setFinalArtifact("");
    setPreviousDrafts([]);
    setIsFinalReady(false);
    setTokens(null);
    setLatencyMs(null);
    setPendingApprovalNodes([]);
    setExecutionPlan([]);
    setIsRunning(false);
    setLogs([]);
    dispatchLive({ type: "REHYDRATE_STATE" });
    setLoadedId("");
    if (!workspaceId) return;
    fetch(`${API_BASE_URL}/workspace/${encodeURIComponent(workspaceId)}/state`)
      .then(async (response) => {
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(detail || `State request failed with HTTP ${response.status}`);
        }
        return response.json();
      })
      .then((data) => {
        if (!isMounted) return;
        applyRehydratedState(data);
        if (data.timeline?.length) addLog("Loaded the last saved run.", "success");
        setLoadedId(workspaceId);
      })
      .catch((error) => {
        if (!isMounted) return;
        console.error("Failed to load workspace state:", error);
        const message = error instanceof Error ? error.message : String(error);
        addLog(`Failed to load workspace state: ${message}`, "error");
        setLoadedId(workspaceId);
      });

    return () => {
      isMounted = false;
    };
  }, [workspaceId, addLog, applyRehydratedState]);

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
      try {
        const data = JSON.parse(event.data);

        // Streamed text, progress notes, run status and node timings.
        dispatchLive(data);
        // Messages replayed to a tab that joined mid-run were logged already.
        const quiet = data.replay === true;

        // --- REHYDRATION LOGIC ---
        // main.py computes the true per-specialist depth from the persisted
        // execution_plan, so the timeline is rendered exactly as sent.
        if (data.type === "REHYDRATE_STATE") {
          applyRehydratedState(data);
          return;
        }

        if (data.type === "RUN_STATUS") {
          const status: string = data.status;
          if (status === "running" || status === "paused") setIsRunning(true);
          if (["completed", "cancelled", "error", "idle"].includes(status)) setIsRunning(false);
          if (status === "cancelled") {
            setPendingApprovalNodes([]);
            if (!quiet) addLog("Run stopped.", "info");
          }
          if (status === "idle" && data.message && !quiet) addLog(data.message, "info");
          return;
        }

        if (data.type === "NODE_ACTIVITY") {
          if (quiet) return;
          const phase: string = data.phase ?? "";
          const label: string = data.label ?? "";
          const who = agentLabel(data.node ?? "");
          if (phase === "fallback" || phase === "retry" || phase === "notice") {
            addLog(`${who}: ${label}`, "info");
          } else if (phase === "search" && data.status === "error") {
            addLog(`${who}: ${label}`, "error");
          } else if (phase === "search" && data.status === "done") {
            addLog(`${who}: ${label}`, "success");
          } else if (phase === "plan" || phase === "write" || phase === "model") {
            addLog(`${who}: ${label}`, "info");
          }
          return;
        }

        if (data.type === "NODE_STREAM") return;

        // --- NODE_UPDATE LOGIC ---
        if (data.type === "NODE_UPDATE") {
          const { node, status, log, artifact, specialist_name, specialist_output, depth, owner } = data;
          // What an approval is for, and which request it is: an agent can ask
          // again about its next tool without running in between.
          const request = (previous?: AgentTimelineNode) => ({
            gated: status === "pending" ? data.gated : undefined,
            tool: status === "pending" ? ((data.tool as ToolRequest | null) ?? undefined) : undefined,
            asked: (previous?.asked ?? 0) + (status === "pending" && data.gated !== false ? 1 : 0),
          });
          const livePlan = data.execution_plan ?? data.execution_queue;
          if (Array.isArray(livePlan)) setExecutionPlan(livePlan);

          if (log && !quiet) {
            const level =
              status === "error"
                ? "error"
                : status === "completed"
                ? "success"
                : "info";
            addLog(log, level);
          }

          // MCP: one terminal line per tool call this agent made.
          // (Tool-approval requests themselves already arrive as `log`
          // text with status "pending", handled above.)
          if (Array.isArray(data.tool_calls) && !quiet) {
            for (const call of data.tool_calls as ToolCallInfo[]) {
              const args = JSON.stringify(call.arguments ?? {});
              addLog(
                `Tool ${call.tool} [${call.status}] ${call.ms ?? 0}ms ${
                  args.length > 160 ? args.slice(0, 160) + "…" : args
                }`,
                call.status === "ok"
                  ? "success"
                  : call.status === "denied"
                  ? "info"
                  : "error"
              );
            }
          }

          // A node status of "error" never cleared isRunning, so the Run
          // button stayed disabled forever after any backend exception
          // until a manual refresh.
          if (status === "error") {
            setIsRunning(false);
          }

          // Only a gated agent asks; the rest of its parallel step just waits.
          if (status === "pending" && data.gated !== false) {
            setIsRunning(true);
            setPendingApprovalNodes((prev) =>
              prev.includes(node) ? prev : [...prev, node]
            );
          } else if (["completed", "error", "cancelled", "skipped"].includes(status)) {
            setPendingApprovalNodes((prev) => prev.filter((name) => name !== node));
          }

          setAgentTimeline((prev) => {
            const existingIndex = prev.findIndex((item) => item.id === node);

            // Normal case: same node transitioning status (running -> completed / error).
            if (existingIndex >= 0 && !(status === "running" && prev[existingIndex].status === "completed")) {
              const updated = [...prev];
              updated[existingIndex] = {
                ...updated[existingIndex],
                status: status,
                owner: owner ?? updated[existingIndex].owner,
                ...request(updated[existingIndex]),
                depth: depth ?? updated[existingIndex].depth,
              };
              return updated;
            }

            // Mitigation: if this node already exists and had already
            // completed, and we're now seeing it go "running" again,
            // that's a genuine repeat call to the same specialist within
            // one run. The old code silently overwrote the first
            // occurrence in place, losing its final status/output. Give
            // repeat calls a distinct id so both show up.
            if (existingIndex >= 0) {
              const repeatCount = prev.filter(
                (item) => item.id === node || item.id.startsWith(`${node}__`)
              ).length;
              return [
                ...prev,
                {
                  id: `${node}__${repeatCount}`,
                  label: agentLabel(node),
                  kind: getAgentKind(node),
                  status: status,
                  owner,
                  ...request(),
                  depth,
                },
              ];
            }

            return [
              ...prev,
              {
                id: node,
                label: agentLabel(node),
                kind: getAgentKind(node),
                status: status,
                owner,
                ...request(),
                depth,
              },
            ];
          });

          if (
            getAgentKind(node) === "specialist" &&
            status === "completed" &&
            artifact
          ) {
            setSpecialistResults((prev) => {
              if (!prev.some((item) => item.id === node)) {
                return [
                  ...prev,
                  {
                    id: node,
                    label: agentLabel(node),
                    output: artifact,
                  },
                ];
              }
              const repeatCount = prev.filter(
                (item) => item.id === node || item.id.startsWith(`${node}__`)
              ).length;
              return [
                ...prev,
                {
                  id: `${node}__${repeatCount}`,
                  label: `${agentLabel(node)} (${repeatCount + 1})`,
                  output: artifact,
                },
              ];
            });
          }

          if (node === "merger" && status === "completed") {
            if (artifact) setFinalArtifact(artifact);
            setIsFinalReady(true);
            setIsRunning(false);

            if (data.tokens !== undefined) setTokens(data.tokens);
            if (data.latency_ms !== undefined) setLatencyMs(data.latency_ms);

            if (specialist_name && specialist_output) {
              const names = Array.isArray(specialist_name)
                ? specialist_name
                : specialist_name.split(",").map((s: string) => s.trim());

              const outputs = Array.isArray(specialist_output)
                ? specialist_output
                : [specialist_output];

              setSpecialistResults((prev) => {
                if (prev.length > 0) return prev;
                return names.map((name: string, i: number) => ({
                  id: name,
                  label: agentLabel(name),
                  output: outputs[i] || outputs[0] || "",
                }));
              });
            }
          }
        }
      } catch (err) {
        console.error("Failed to parse websocket message:", err);
      }
    };

    const connect = () => {
      if (!isMounted) return;
      const ws = new WebSocket(`${WS_BASE_URL}/ws/${workspaceId}`);
      socketRef.current = ws;
      setConnectionStatus("connecting");

      ws.onopen = () => {
        if (!isMounted) return;
        attempts = 0;
        setConnectionStatus("connected");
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
        setIsRunning(false);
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
          addLog("Disconnected from the backend. Reload the page to retry.", "error");
        }
      };
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socketRef.current?.close();
    };
  }, [workspaceId, addLog, applyRehydratedState, stateLoaded]);

  /** False when it could not be sent. */
  const sendAction = useCallback(
    (action: "approve" | "deny"): boolean => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        toast("Not connected to the backend, so your answer was not sent.", "error");
        return false;
      }

      socket.send(JSON.stringify({ action }));
      setPendingApprovalNodes([]);
      addLog(
        action === "approve"
          ? "Approval sent. Resuming workflow…"
          : "Denial sent. Skipping the pending agent…",
        "info"
      );
      return true;
    },
    [addLog]
  );

  const sendCancel = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      toast("Not connected to the backend, so the run was not stopped.", "error");
      return;
    }
    socket.send(JSON.stringify({ action: "cancel" }));
    addLog("Stopping the run…", "info");
  }, [addLog]);

  /** False when the run could not be started. */
  const sendPrompt = useCallback(
    (prompt: string, fileContext: string = "", mode: "creator" | "modifier" = "creator", rerunTarget: string = ""): boolean => {
      if (!socketRef.current) return false;

      if (socketRef.current.readyState === WebSocket.CONNECTING) {
        toast("Still connecting to the workspace. Try again in a moment.", "info");
        return false;
      }

      if (socketRef.current.readyState === WebSocket.CLOSED || socketRef.current.readyState === WebSocket.CLOSING) {
        toast("The backend is not reachable. Check that it is running, then reload the page.", "error");
        return false;
      }

      setIsRunning(true);
      setIsFinalReady(false);

      if (mode === "creator") {
        setFinalArtifact("");
        setSpecialistResults([]);
        setTokens(null);
        setLatencyMs(null);
        // The last run's plan would show as this run's until the new one arrives.
        setExecutionPlan([]);

        setAgentTimeline([
          {
            id: "orchestrator",
            label: agentLabel("orchestrator"),
            kind: "orchestrator",
            status: "pending",
            depth: 0,
          },
        ]);
      } else {
        if (finalArtifact.trim()) {
          setPreviousDrafts((prev) => [...prev, finalArtifact]);
        }
        // In Modifier mode, just update the orchestrator status, keep existing UI artifacts.
        // FIX: this used to *push* a second entry with id: "orchestrator"
        // instead of updating the existing one. Two timeline items then
        // shared the same id, and every later `findIndex(item => item.id ===
        // node)` for "orchestrator" matched the first (stale, already-
        // completed) entry — so live status updates for the new run landed
        // on the wrong node. Replace the existing orchestrator entry in
        // place instead of appending a duplicate.
        setAgentTimeline((prev) => {
          const existingIndex = prev.findIndex((item) => item.id === "orchestrator");
          const updatedNode: AgentTimelineNode = {
            id: "orchestrator",
            label: "Orchestrator (Editing)",
            kind: "orchestrator",
            status: "pending",
            depth: 0,
          };

          if (existingIndex >= 0) {
            const next = [...prev];
            next[existingIndex] = updatedNode;
            return next;
          }
          return [...prev, updatedNode];
        });
      }

      addLog(`Initiated workflow: "${prompt.slice(0, 50)}${prompt.length > 50 ? "..." : ""}"`);

      socketRef.current.send(
        JSON.stringify({
          prompt,
          file_context: fileContext,
          mode,
          rerun_target: rerunTarget,
        })
      );
      return true;
    },
    [addLog, finalArtifact]
  );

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
    pendingApprovalNodes,
    executionPlan,
    sendPrompt,
    sendAction,
    sendCancel,
    live,
    stateLoaded,
  };
}