"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentTimelineNode,
  ConnectionStatus,
  LogEntry,
  SpecialistResult,
  ExecutionPlan,
} from "@/lib/types";

const WS_BASE_URL =
  process.env.NEXT_PUBLIC_WS_URL || "ws://localhost:8000";

// MCP: shape of one entry in NODE_UPDATE.tool_calls (built by run_with_tools
// in core/common.py).
interface ToolCallInfo {
  tool: string;
  arguments?: unknown;
  status: string; // "ok" | "error" | "denied" | "tools_unsupported"
  ms?: number;
}

function formatLabel(name: string): string {
  return name
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function getAgentKind(nodeName: string): AgentTimelineNode["kind"] {
  if (nodeName === "orchestrator") return "orchestrator";
  if (nodeName === "merger") return "merger";
  return "specialist";
}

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
  const [stateLoaded, setStateLoaded] = useState(false);

  const socketRef = useRef<WebSocket | null>(null);

  const addLog = useCallback(
    (message: string, level: LogEntry["level"] = "info") => {
      const newEntry: LogEntry = {
        id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString([], { hour12: false }),
        level,
        message,
      };
      setLogs((prev) => [...prev, newEntry]);
    },
    []
  );

  const applyRehydratedState = useCallback(
    (data: any) => {
      const { values, timeline, pending_approval_nodes } = data;
      if (Array.isArray(values?.execution_plan)) {
        setExecutionPlan(values.execution_plan);
      }
      const pendingNodes = Array.isArray(pending_approval_nodes)
        ? pending_approval_nodes
        : [];
      setPendingApprovalNodes(pendingNodes);
      if (pendingNodes.length > 0) setIsRunning(true);

      const rehydratedTimeline: AgentTimelineNode[] = Array.isArray(timeline)
        ? timeline.map((node: any) => ({
            id: node.id,
            label: node.label ?? formatLabel(node.id),
            kind: (node.kind as AgentTimelineNode["kind"]) ?? getAgentKind(node.id),
            status: node.status ?? "completed",
            // @ts-ignore — depth is a display-only extension, see types.ts
            depth: node.depth,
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
              label: formatLabel(name),
              output: outputs[i] || outputs[0] || "",
            }))
          );
        }
      }

      setAgentTimeline(rehydratedTimeline);
      addLog("Rehydrated state from database checkpoint.", "success");
    },
    [addLog]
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
    setStateLoaded(false);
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
        setStateLoaded(true);
      })
      .catch((error) => {
        if (!isMounted) return;
        console.error("Failed to load workspace state:", error);
        const message = error instanceof Error ? error.message : String(error);
        addLog(`Failed to load workspace state: ${message}`, "error");
        setStateLoaded(true);
      });

    return () => {
      isMounted = false;
    };
  }, [workspaceId, addLog, applyRehydratedState]);

  // Initialize and maintain WebSocket connection
  useEffect(() => {
    let isMounted = true;
    if (!stateLoaded) return;

    const url = `${WS_BASE_URL}/ws/${workspaceId}`;
    const ws = new WebSocket(url);
    socketRef.current = ws;

    setConnectionStatus("connecting");

    ws.onopen = () => {
      if (!isMounted) return;
      setConnectionStatus("connected");
      addLog(`Connected to workspace [${workspaceId}]`, "info");
    };

    ws.onclose = () => {
      if (!isMounted) return;
      setConnectionStatus("disconnected");
      setIsRunning(false);
      addLog("Disconnected from backend server", "error");
    };

    ws.onerror = () => {
      if (!isMounted) return;
      setConnectionStatus("disconnected");
      setIsRunning(false);
      addLog("WebSocket encountered an error", "error");
    };

    ws.onmessage = (event) => {
        if (!isMounted) return;
        try {
          const data = JSON.parse(event.data);

          // --- REHYDRATION LOGIC ---
          if (data.type === "REHYDRATE_STATE") {
            const { values, timeline, pending_approval_nodes } = data;
            if (Array.isArray(values?.execution_plan)) {
              setExecutionPlan(values.execution_plan);
            }

            const pendingNodes = Array.isArray(pending_approval_nodes) ? pending_approval_nodes : [];
            setPendingApprovalNodes(pendingNodes);
            if (pendingNodes.length > 0) setIsRunning(true);

            // FIX: this used to rebuild the timeline itself from `values`,
            // guessing every specialist's depth (either lumping them all
            // into one row, or — after an earlier fix — spreading them one
            // per row). Neither guess reflects whether the run actually was
            // parallel or sequential, which broke the parallel-batch
            // visualization on reconnect. main.py now persists the
            // orchestrator's real execution_plan and computes the true
            // per-specialist depth from it server-side — the frontend just
            // renders whatever `timeline` it's given instead of re-deriving it.
            const rehydratedTimeline: AgentTimelineNode[] = Array.isArray(timeline)
              ? timeline.map((node: any) => ({
                  id: node.id,
                  label: node.label ?? formatLabel(node.id),
                  kind: (node.kind as AgentTimelineNode["kind"]) ?? getAgentKind(node.id),
                  status: node.status ?? "completed",
                  // @ts-ignore — depth is a display-only extension, see types.ts
                  depth: node.depth,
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
                    label: formatLabel(name),
                    output: outputs[i] || outputs[0] || "",
                  }))
                );
              }
            }

            setAgentTimeline(rehydratedTimeline);
            addLog("Rehydrated state from database checkpoint.", "success");
            return;
          }

          // --- NODE_UPDATE LOGIC ---
          if (data.type === "NODE_UPDATE") {
            const { node, status, log, artifact, specialist_name, specialist_output, depth, owner } = data;
            const livePlan = data.execution_plan ?? data.execution_queue;
            if (Array.isArray(livePlan)) setExecutionPlan(livePlan);

            if (log) {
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
            if (Array.isArray(data.tool_calls)) {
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

            if (status === "pending") {
              setIsRunning(true);
              setPendingApprovalNodes((prev) =>
                prev.includes(node) ? prev : [...prev, node]
              );
            } else if (status === "completed" || status === "error") {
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
                  // @ts-ignore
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
                    label: formatLabel(node),
                    kind: getAgentKind(node),
                    status: status,
                    owner,
                    // @ts-ignore
                    depth,
                  },
                ];
              }

              return [
                ...prev,
                {
                  id: node,
                  label: formatLabel(node),
                  kind: getAgentKind(node),
                  status: status,
                  owner,
                  // @ts-ignore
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
                      label: formatLabel(node),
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
                    label: `${formatLabel(node)} (${repeatCount + 1})`,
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
                    label: formatLabel(name),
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

    return () => {
      isMounted = false;
      ws.close();
    };
  }, [workspaceId, addLog, applyRehydratedState, stateLoaded]);

  const sendAction = useCallback(
    (action: "approve" | "deny") => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        addLog("Cannot send approval: WebSocket is not connected.", "error");
        return;
      }

      socket.send(JSON.stringify({ action }));
      setPendingApprovalNodes([]);
      addLog(
        action === "approve"
          ? "Approval sent. Resuming workflow…"
          : "Denial sent. Skipping the pending agent…",
        "info"
      );
    },
    [addLog]
  );

  const sendPrompt = useCallback(
    (prompt: string, fileContext: string = "", mode: "creator" | "modifier" = "creator", rerunTarget: string = "") => {
      if (!socketRef.current) return;

      if (socketRef.current.readyState === WebSocket.CONNECTING) {
        addLog("Still connecting to workspace... please wait a second and try again.", "info");
        return;
      }

      if (socketRef.current.readyState === WebSocket.CLOSED || socketRef.current.readyState === WebSocket.CLOSING) {
        addLog("Socket is dead. Check your FastAPI terminal for Python crash logs, then refresh.", "error");
        return;
      }

      setIsRunning(true);
      setIsFinalReady(false);

      if (mode === "creator") {
        setFinalArtifact("");
        setSpecialistResults([]);
        setTokens(null);
        setLatencyMs(null);

        setAgentTimeline([
          {
            id: "orchestrator",
            label: "Orchestrator",
            kind: "orchestrator",
            status: "pending",
            // @ts-ignore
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
            // @ts-ignore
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
  };
}