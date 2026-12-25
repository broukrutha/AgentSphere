"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  AgentTimelineNode,
  ConnectionStatus,
  ExecutionPlan,
  LogEntry,
  NodeStatus,
  SpecialistResult,
  ToolApprovalInfo,
} from "@/lib/types";
import { initialLiveRun, liveReducer } from "@/lib/liveRun";
import {
  API_BASE_URL,
  WS_BASE_URL,
  extractApiError,
  withTimeoutSignal,
} from "@/lib/workspaceApi";

const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_LOG_ENTRIES = 500;
const VALID_NODE_STATUSES = new Set<NodeStatus>([
  "idle",
  "pending",
  "running",
  "completed",
  "error",
  "cancelled",
]);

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
    owner?: string | null;
    gated?: boolean;
    model?: string;
    latency_ms?: number;
    sources?: unknown[];
    tool?: unknown;
  }>;
  pending_approval_nodes?: string[];
  pending_tool_approvals?: Record<string, unknown>;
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

function normalizeToolApproval(raw: unknown): ToolApprovalInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj.name === "string" && obj.name.trim()
      ? obj.name.trim()
      : typeof obj.tool === "string" && obj.tool.trim()
      ? obj.tool.trim()
      : "";
  if (!name) return null;
  const args =
    obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments)
      ? (obj.arguments as Record<string, unknown>)
      : undefined;
  const fingerprint =
    typeof obj.fingerprint === "string" && obj.fingerprint ? obj.fingerprint : undefined;
  return {
    name,
    ...(args ? { arguments: args } : {}),
    ...(fingerprint ? { fingerprint } : {}),
  };
}

function normalizeSpecialistNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function buildSpecialistResults(names: string[], rawOutputs: unknown): SpecialistResult[] {
  const outputs = Array.isArray(rawOutputs)
    ? rawOutputs
    : typeof rawOutputs === "string"
    ? [rawOutputs]
    : [];
  const counts = new Map<string, number>();
  return names.map((name, i) => {
    const count = counts.get(name) ?? 0;
    counts.set(name, count + 1);
    const id = count === 0 ? name : `${name}__${count}`;
    const label = count === 0 ? formatLabel(name) : `${formatLabel(name)} (${count + 1})`;
    const output = typeof outputs[i] === "string" ? outputs[i] : "";
    return { id, label, output };
  });
}

function findLastMatchingIndex(
  items: AgentTimelineNode[],
  node: string,
  predicate?: (item: AgentTimelineNode) => boolean
): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.id !== node && !item.id.startsWith(`${node}__`)) continue;
    if (!predicate || predicate(item)) return i;
  }
  return -1;
}

function isValidNodeStatus(value: unknown): value is NodeStatus {
  return typeof value === "string" && VALID_NODE_STATUSES.has(value as NodeStatus);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record;
  const next = { ...record };
  delete next[key];
  return next;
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
  const [pendingToolApprovals, setPendingToolApprovals] = useState<
    Record<string, ToolApprovalInfo>
  >({});
  const [executionPlan, setExecutionPlan] = useState<ExecutionPlan>([]);
  const [loadedWorkspaceId, setLoadedWorkspaceId] = useState<string | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [live, dispatchLive] = useReducer(liveReducer, initialLiveRun);

  const socketRef = useRef<WebSocket | null>(null);
  const rehydratedCountsRef = useRef<Map<string, number>>(new Map());
  const replayCompletedCountsRef = useRef<Map<string, number>>(new Map());
  const seenSeqsRef = useRef<Set<number>>(new Set());

  const clearReplayTracking = useCallback(() => {
    rehydratedCountsRef.current.clear();
    replayCompletedCountsRef.current.clear();
    seenSeqsRef.current.clear();
  }, []);

  const addLog = useCallback(
    (message: string, level: LogEntry["level"] = "info") => {
      const newEntry: LogEntry = {
        id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString([], { hour12: false }),
        level,
        message,
      };
      setLogs((prev) => {
        const next = [...prev, newEntry];
        return next.length > MAX_LOG_ENTRIES ? next.slice(-MAX_LOG_ENTRIES) : next;
      });
    },
    []
  );

  const applyRehydratedState = useCallback(
    (rawData: unknown) => {
      if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) return;
      const data = rawData as RehydratePayload;
      const { values, timeline, pending_approval_nodes, pending_tool_approvals } = data;

      clearReplayTracking();
      dispatchLive({ ...(data as Record<string, unknown>), type: "REHYDRATE_STATE" });

      const pendingNodes = Array.isArray(pending_approval_nodes)
        ? pending_approval_nodes.filter((id): id is string => typeof id === "string" && !!id)
        : [];
      setPendingApprovalNodes(pendingNodes);
      setIsRunning(pendingNodes.length > 0);

      const nextToolApprovals: Record<string, ToolApprovalInfo> = {};
      if (
        pending_tool_approvals &&
        typeof pending_tool_approvals === "object" &&
        !Array.isArray(pending_tool_approvals)
      ) {
        for (const [nodeId, rawTool] of Object.entries(pending_tool_approvals)) {
          const normalized = normalizeToolApproval(rawTool);
          if (normalized) nextToolApprovals[nodeId] = normalized;
        }
      }

      const counts = new Map<string, number>();
      const rehydratedTimeline: AgentTimelineNode[] = [];
      if (Array.isArray(timeline)) {
        for (const node of timeline) {
          if (!node || typeof node !== "object" || Array.isArray(node)) continue;
          if (typeof node.id !== "string" || !node.id) continue;
          const baseId = node.id.split("__")[0];
          const count = counts.get(baseId) ?? 0;
          counts.set(baseId, count + 1);
          const dedupedId = count === 0 ? node.id : `${baseId}__${count}`;
          const normalizedTool = normalizeToolApproval(node.tool) ?? undefined;
          if (normalizedTool && pendingNodes.includes(baseId) && !Object.hasOwn(nextToolApprovals, baseId)) {
            nextToolApprovals[baseId] = normalizedTool;
          }
          rehydratedTimeline.push({
            id: dedupedId,
            label:
              typeof node.label === "string" && node.label
                ? node.label
                : count === 0
                ? formatLabel(baseId)
                : `${formatLabel(baseId)} (${count + 1})`,
            kind:
              node.kind === "orchestrator" || node.kind === "specialist" || node.kind === "merger"
                ? node.kind
                : getAgentKind(baseId),
            status: isValidNodeStatus(node.status) ? node.status : "completed",
            depth: isFiniteNumber(node.depth) ? node.depth : undefined,
            owner: typeof node.owner === "string" ? node.owner : undefined,
            gated: typeof node.gated === "boolean" ? node.gated : undefined,
            tool: normalizedTool,
          });
        }
      }
      rehydratedCountsRef.current = counts;
      setPendingToolApprovals(nextToolApprovals);
      setAgentTimeline(rehydratedTimeline);

      if (values && typeof values === "object" && !Array.isArray(values)) {
        setExecutionPlan(Array.isArray(values.execution_plan) ? values.execution_plan : []);

        const artifact = typeof values.final_artifact === "string" ? values.final_artifact : "";
        setFinalArtifact(artifact);
        setIsFinalReady(Boolean(artifact));

        setTokens(isFiniteNumber(values.tokens) ? values.tokens : null);
        setLatencyMs(isFiniteNumber(values.latency_ms) ? values.latency_ms : null);

        const names = normalizeSpecialistNames(values.specialist_name);
        if (names.length > 0 && values.specialist_output !== undefined) {
          setSpecialistResults(buildSpecialistResults(names, values.specialist_output));
        } else {
          setSpecialistResults([]);
        }
      } else {
        setExecutionPlan([]);
        setFinalArtifact("");
        setIsFinalReady(false);
        setTokens(null);
        setLatencyMs(null);
        setSpecialistResults([]);
      }

      const hasState =
        rehydratedTimeline.length > 0 ||
        Boolean(values && typeof values.final_artifact === "string" && values.final_artifact) ||
        pendingNodes.length > 0;
      if (hasState) {
        addLog("Rehydrated state from database checkpoint.", "success");
      }
    },
    [addLog, clearReplayTracking]
  );

  // Load the checkpoint before opening the live socket so a direct route
  // renders its persisted graph immediately rather than waiting for the
  // WebSocket handshake to deliver the same payload.
  useEffect(() => {
    let isMounted = true;
    clearReplayTracking();

    setAgentTimeline([]);
    setSpecialistResults([]);
    setFinalArtifact("");
    setPreviousDrafts([]);
    setIsFinalReady(false);
    setLogs([]);
    setTokens(null);
    setLatencyMs(null);
    setIsRunning(false);
    setPendingApprovalNodes([]);
    setPendingToolApprovals({});
    setExecutionPlan([]);
    setLoadedWorkspaceId(null);
    dispatchLive({ type: "RESET" });

    if (!workspaceId || workspaceId === "ws_pending") {
      setConnectionStatus("disconnected");
      return;
    }

    setConnectionStatus("connecting");
    const unmountController = new AbortController();
    const timeout = withTimeoutSignal(unmountController.signal, 15_000);

    fetch(`${API_BASE_URL}/workspace/${encodeURIComponent(workspaceId)}/state`, {
      cache: "no-store",
      signal: timeout.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const detail = await extractApiError(
            response,
            `State request failed with HTTP ${response.status}`
          );
          throw new Error(detail);
        }
        return response.json();
      })
      .then((data) => {
        if (!isMounted || unmountController.signal.aborted) return;
        applyRehydratedState(data);
        setLoadedWorkspaceId(workspaceId);
      })
      .catch((error) => {
        if (!isMounted || unmountController.signal.aborted) return;
        console.error("Failed to load workspace state:", error);
        const message = error instanceof Error ? error.message : String(error);
        addLog(`Failed to load workspace state: ${message}`, "error");
        setLoadedWorkspaceId(workspaceId);
      })
      .finally(() => {
        timeout.cleanup();
      });

    return () => {
      isMounted = false;
      timeout.cleanup();
      unmountController.abort();
    };
  }, [workspaceId, addLog, applyRehydratedState, clearReplayTracking]);

  // Initialize and maintain the WebSocket connection, reconnecting with
  // exponential backoff (up to MAX_RECONNECT_ATTEMPTS) if the backend restarts
  // or the network drops. Each successful (re)connect gets a fresh
  // REHYDRATE_STATE from the server, so the UI catches up automatically.
  useEffect(() => {
    if (!workspaceId || workspaceId === "ws_pending" || loadedWorkspaceId !== workspaceId) {
      return;
    }
    let isMounted = true;
    let attempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (!isMounted) return;
      const ws = new WebSocket(`${WS_BASE_URL}/ws/${encodeURIComponent(workspaceId)}`);
      socketRef.current = ws;
      setConnectionStatus("connecting");

      const handleMessage = (event: MessageEvent) => {
        if (!isMounted || socketRef.current !== ws) return;
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          const data = parsed as Record<string, unknown>;
          const msgType = typeof data.type === "string" ? data.type : "";
          const quiet = data.replay === true;

          // Deduplicate replayed messages that carry a sequence number.
          if (quiet && isFiniteNumber(data.seq)) {
            if (seenSeqsRef.current.has(data.seq)) return;
            seenSeqsRef.current.add(data.seq);
          }

          // Streamed text, progress notes, run status and node timings.
          dispatchLive(data);

          // --- REHYDRATION LOGIC ---
          // main.py computes the true per-specialist depth from the persisted
          // execution_plan, so the timeline is rendered exactly as sent.
          if (msgType === "REHYDRATE_STATE") {
            applyRehydratedState(data);
            return;
          }

          if (msgType === "RUN_STATUS") {
            const status = typeof data.status === "string" ? data.status : "";
            if (status === "running") {
              setIsRunning(true);
              if (data.resume !== true && !quiet) {
                clearReplayTracking();
                setPendingApprovalNodes([]);
                setPendingToolApprovals({});
              }
            } else if (status === "paused") {
              setIsRunning(true);
            } else if (
              status === "completed" ||
              status === "cancelled" ||
              status === "error" ||
              status === "idle"
            ) {
              setIsRunning(false);
              setPendingApprovalNodes([]);
              setPendingToolApprovals({});
              if (status === "cancelled" && !quiet) {
                addLog("Run stopped.", "info");
              }
              if (status === "idle" && typeof data.message === "string" && data.message && !quiet) {
                addLog(data.message, "info");
              }
            }
            return;
          }

          if (msgType === "NODE_ACTIVITY") {
            if (quiet) return;
            const phase = typeof data.phase === "string" ? data.phase : "";
            const label = typeof data.label === "string" ? data.label : "";
            const nodeName = typeof data.node === "string" ? data.node : "";
            const who = formatLabel(nodeName);
            if (!label) return;
            if (phase === "fallback" || phase === "retry" || phase === "notice") {
              addLog(`${who}: ${label}`, "info");
            } else if (phase === "search" && data.status === "error") {
              addLog(`${who}: ${label}`, "error");
            } else if (phase === "search" && data.status === "done") {
              addLog(`${who}: ${label}`, "success");
            } else if (
              phase === "plan" ||
              phase === "write" ||
              phase === "model" ||
              phase === "tool"
            ) {
              addLog(`${who}: ${label}`, "info");
            }
            return;
          }

          if (msgType === "NODE_STREAM") return;

          // --- NODE_UPDATE LOGIC ---
          if (msgType === "NODE_UPDATE") {
            const node = typeof data.node === "string" ? data.node : "";
            const status = data.status;
            if (!node || !isValidNodeStatus(status)) return;

            const log = typeof data.log === "string" ? data.log : "";
            const artifact = typeof data.artifact === "string" ? data.artifact : "";
            const depth = isFiniteNumber(data.depth) ? data.depth : undefined;
            const owner = typeof data.owner === "string" ? data.owner : undefined;
            const gated = typeof data.gated === "boolean" ? data.gated : undefined;
            const toolInfo = normalizeToolApproval(data.tool) ?? undefined;
            const livePlan = data.execution_plan ?? data.execution_queue;
            if (Array.isArray(livePlan)) setExecutionPlan(livePlan as ExecutionPlan);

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
              for (const rawCall of data.tool_calls) {
                if (!rawCall || typeof rawCall !== "object") continue;
                const call = rawCall as ToolCallInfo;
                if (typeof call.tool !== "string" || typeof call.status !== "string") continue;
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

            // Track HITL approvals; RUN_STATUS governs isRunning.
            if (status === "pending" && data.gated !== false) {
              setPendingApprovalNodes((prev) =>
                prev.includes(node) ? prev : [...prev, node]
              );
              if (toolInfo) {
                setPendingToolApprovals((prev) => ({ ...prev, [node]: toolInfo }));
              }
            } else if (
              status === "running" ||
              status === "completed" ||
              status === "error" ||
              status === "cancelled"
            ) {
              setPendingApprovalNodes((prev) => prev.filter((name) => name !== node));
              setPendingToolApprovals((prev) => omitKey(prev, node));
            }

            const baseId = node.split("__")[0];
            const rehydratedCount = rehydratedCountsRef.current.get(baseId) ?? 0;
            const prevReplayCompleted = replayCompletedCountsRef.current.get(baseId) ?? 0;
            let skipDuplicateSpecialistResult = false;

            if (quiet && status === "running" && prevReplayCompleted < rehydratedCount) {
              // This replay "running" belongs to a node already rehydrated from checkpoint.
              setAgentTimeline((prev) => {
                const idx = findLastMatchingIndex(
                  prev,
                  baseId,
                  (item) => item.status === "pending" || item.status === "running"
                );
                if (idx === -1) return prev;
                const updated = [...prev];
                updated[idx] = {
                  ...updated[idx],
                  status: "running",
                  owner: owner ?? updated[idx].owner,
                  depth: depth ?? updated[idx].depth,
                };
                return updated;
              });
              return;
            }

            if (
              quiet &&
              (status === "completed" || status === "error" || status === "cancelled") &&
              prevReplayCompleted < rehydratedCount
            ) {
              replayCompletedCountsRef.current.set(baseId, prevReplayCompleted + 1);
              skipDuplicateSpecialistResult = true;
            }

            setAgentTimeline((prev) => {
              if (status === "running") {
                const activeIdx = findLastMatchingIndex(
                  prev,
                  baseId,
                  (item) => item.status === "running" || item.status === "pending"
                );
                if (activeIdx >= 0) {
                  const updated = [...prev];
                  updated[activeIdx] = {
                    ...updated[activeIdx],
                    status,
                    owner: owner ?? updated[activeIdx].owner,
                    gated: undefined,
                    tool: undefined,
                    depth: depth ?? updated[activeIdx].depth,
                  };
                  return updated;
                }

                const lastIdx = findLastMatchingIndex(prev, baseId);
                if (lastIdx >= 0) {
                  const repeatCount = prev.filter(
                    (item) => item.id === baseId || item.id.startsWith(`${baseId}__`)
                  ).length;
                  return [
                    ...prev,
                    {
                      id: `${baseId}__${repeatCount}`,
                      label: `${formatLabel(baseId)} (${repeatCount + 1})`,
                      kind: getAgentKind(baseId),
                      status,
                      owner,
                      depth,
                    },
                  ];
                }

                return [
                  ...prev,
                  {
                    id: node,
                    label: formatLabel(baseId),
                    kind: getAgentKind(baseId),
                    status,
                    owner,
                    depth,
                  },
                ];
              }

              // Non-running transition: match the most recent open node first,
              // otherwise the most recent occurrence with the same base id.
              const activeIdx = findLastMatchingIndex(
                prev,
                baseId,
                (item) => item.status === "running" || item.status === "pending"
              );
              const targetIdx =
                activeIdx >= 0 ? activeIdx : findLastMatchingIndex(prev, baseId);

              if (targetIdx >= 0) {
                const updated = [...prev];
                updated[targetIdx] = {
                  ...updated[targetIdx],
                  status,
                  owner: owner ?? updated[targetIdx].owner,
                  gated: status === "pending" ? gated : undefined,
                  tool: status === "pending" ? toolInfo : undefined,
                  depth: depth ?? updated[targetIdx].depth,
                };
                return updated;
              }

              return [
                ...prev,
                {
                  id: node,
                  label: formatLabel(baseId),
                  kind: getAgentKind(baseId),
                  status,
                  owner,
                  gated: status === "pending" ? gated : undefined,
                  tool: status === "pending" ? toolInfo : undefined,
                  depth,
                },
              ];
            });

            if (
              getAgentKind(baseId) === "specialist" &&
              status === "completed" &&
              artifact &&
              !skipDuplicateSpecialistResult
            ) {
              setSpecialistResults((prev) => {
                if (!prev.some((item) => item.id === baseId)) {
                  return [
                    ...prev,
                    {
                      id: baseId,
                      label: formatLabel(baseId),
                      output: artifact,
                    },
                  ];
                }
                const repeatCount = prev.filter(
                  (item) => item.id === baseId || item.id.startsWith(`${baseId}__`)
                ).length;
                return [
                  ...prev,
                  {
                    id: `${baseId}__${repeatCount}`,
                    label: `${formatLabel(baseId)} (${repeatCount + 1})`,
                    output: artifact,
                  },
                ];
              });
            }

            if (baseId === "merger" && status === "completed") {
              if (artifact) setFinalArtifact(artifact);
              setIsFinalReady(true);

              if (isFiniteNumber(data.tokens)) setTokens(data.tokens);
              const modelTime = isFiniteNumber(data.compute_ms)
                ? data.compute_ms
                : isFiniteNumber(data.latency_ms)
                ? data.latency_ms
                : undefined;
              if (modelTime !== undefined) setLatencyMs(modelTime);

              const names = normalizeSpecialistNames(data.specialist_name);
              if (names.length > 0 && data.specialist_output !== undefined) {
                setSpecialistResults((prev) => {
                  if (prev.length > 0) return prev;
                  return buildSpecialistResults(names, data.specialist_output);
                });
              }
            }
          }
        } catch (err) {
          console.error("Failed to parse websocket message:", err);
        }
      };

      ws.onopen = () => {
        if (!isMounted || socketRef.current !== ws) return;
        attempts = 0;
        setConnectionStatus("connected");
        addLog(`Connected to workspace [${workspaceId}]`, "info");
      };

      ws.onmessage = handleMessage;

      // onclose always follows onerror, so reconnect logic lives there.
      ws.onerror = () => {
        if (!isMounted || socketRef.current !== ws) return;
        addLog("WebSocket encountered an error", "error");
      };

      ws.onclose = (event) => {
        if (!isMounted || socketRef.current !== ws) return;
        socketRef.current = null;
        setIsRunning(false);
        setPendingApprovalNodes([]);
        setPendingToolApprovals({});

        if (event.code === 1008) {
          setConnectionStatus("disconnected");
          addLog(
            "WebSocket connection rejected by server (origin not allowed).",
            "error"
          );
          return;
        }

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
          addLog("Disconnected from backend server. Click reconnect or refresh to retry.", "error");
        }
      };
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const current = socketRef.current;
      socketRef.current = null;
      current?.close();
    };
  }, [workspaceId, addLog, applyRehydratedState, clearReplayTracking, loadedWorkspaceId, reconnectNonce]);

  const reconnect = useCallback(() => {
    setReconnectNonce((n) => n + 1);
  }, []);

  const sendAction = useCallback(
    (action: "approve" | "deny"): boolean => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        addLog("Cannot send approval: WebSocket is not connected.", "error");
        return false;
      }

      try {
        socket.send(JSON.stringify({ action }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        addLog(`Failed to send ${action}: ${message}`, "error");
        return false;
      }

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

  const sendCancel = useCallback((): boolean => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      addLog("Cannot stop the run: WebSocket is not connected.", "error");
      return false;
    }
    try {
      socket.send(JSON.stringify({ action: "cancel" }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      addLog(`Failed to stop the run: ${message}`, "error");
      return false;
    }
    addLog("Stopping the run…", "info");
    return true;
  }, [addLog]);

  const sendPrompt = useCallback(
    (
      prompt: string,
      fileContext: string = "",
      mode: "creator" | "modifier" = "creator",
      rerunTarget: string = ""
    ): boolean => {
      const socket = socketRef.current;
      if (!socket) {
        addLog("Cannot start workflow: WebSocket is not connected.", "error");
        return false;
      }

      if (socket.readyState === WebSocket.CONNECTING) {
        addLog("Still connecting to workspace... please wait a second and try again.", "info");
        return false;
      }

      if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
        addLog("Socket is dead. Check your FastAPI terminal for Python crash logs, then refresh.", "error");
        return false;
      }

      try {
        socket.send(
          JSON.stringify({
            prompt,
            file_context: fileContext,
            mode,
            rerun_target: rerunTarget,
          })
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        addLog(`Failed to send prompt: ${message}`, "error");
        return false;
      }

      // Only clear/update local UI state once the socket actually accepted the frame.
      clearReplayTracking();
      setIsRunning(true);
      setIsFinalReady(false);
      setPendingApprovalNodes([]);
      setPendingToolApprovals({});

      if (mode === "creator") {
        setFinalArtifact("");
        setSpecialistResults([]);
        setTokens(null);
        setLatencyMs(null);
        setExecutionPlan([]);
        setPreviousDrafts([]);
        dispatchLive({ type: "RESET" });

        setAgentTimeline([
          {
            id: "orchestrator",
            label: "Orchestrator",
            kind: "orchestrator",
            status: "pending",
            depth: 0,
          },
        ]);
      } else {
        if (finalArtifact.trim()) {
          setPreviousDrafts((prev) => [...prev, finalArtifact]);
        }
        // In Modifier mode, replace the existing orchestrator entry in place
        // so live updates never land on a stale duplicate entry.
        setAgentTimeline((prev) => {
          const existingIndex = findLastMatchingIndex(prev, "orchestrator");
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
      return true;
    },
    [addLog, clearReplayTracking, finalArtifact]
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
    pendingToolApprovals,
    executionPlan,
    sendPrompt,
    sendAction,
    sendCancel,
    reconnect,
    live,
  };
}