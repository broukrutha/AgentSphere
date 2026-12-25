"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { Hand, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import LoadError from "@/components/LoadError";
import type { McpServer } from "@/components/McpServerForm";
import StagePage from "@/components/stage/StagePage";
import { useStaggerIn } from "@/hooks/useMotion";
import { API, errorText, fetchJson, reasonOf } from "@/lib/api";
import { toast } from "@/lib/toast";

const ConfirmDialog = dynamic(() => import("@/components/ConfirmDialog"), { ssr: false });
const McpServerForm = dynamic(() => import("@/components/McpServerForm"), { ssr: false });

interface McpToolInfo {
  name: string;
  server: string;
  description: string;
  read_only: boolean;
}

function statusOf(status: string): { label: string; tone: string } {
  if (status === "connected") return { label: "Connected", tone: "success" };
  if (status.startsWith("error")) return { label: "Error", tone: "error" };
  if (status === "disabled") return { label: "Disabled", tone: "idle" };
  return { label: status.charAt(0).toUpperCase() + status.slice(1), tone: "running" };
}

const announce = (name: string, status: string) =>
  status.startsWith("error")
    ? toast(`${name} did not connect. Its card shows the error.`, "error")
    : toast(`${name}: ${status}`, status === "connected" ? "success" : "info");

export default function McpServersPage() {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [loadError, setLoadError] = useState("");
  const [testing, setTesting] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  useStaggerIn(listRef, "[data-stagger]", [servers?.length]);

  const load = useCallback(async () => {
    try {
      const [serverData, toolData] = await Promise.all([
        fetchJson<{ servers?: McpServer[] }>("/mcp/servers", "Unable to load the MCP servers"),
        fetchJson<{ tools?: McpToolInfo[] }>("/mcp/tools", "").catch(() => ({ tools: [] })),
      ]);
      setServers(serverData.servers ?? []);
      setTools(toolData.tools ?? []);
      setLoadError("");
    } catch (err) {
      setLoadError(reasonOf(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openForm = (server: McpServer | null) => {
    setEditing(server);
    setFormOpen(true);
  };

  const test = async (name: string) => {
    setTesting(name);
    try {
      const { status } = await fetchJson<{ status: string }>(
        `/mcp/servers/${encodeURIComponent(name)}/reconnect`,
        "Unable to test the connection",
        { method: "POST" }
      );
      announce(name, status);
      await load();
    } catch (err) {
      toast(reasonOf(err), "error");
    } finally {
      setTesting("");
    }
  };

  const remove = async () => {
    const response = await fetch(`${API}/mcp/servers/${encodeURIComponent(deleting)}`, { method: "DELETE" });
    if (!response.ok) throw new Error(await errorText(response, "Unable to delete the server"));
    toast(`Deleted ${deleting}`, "success");
    await load();
  };

  return (
    <StagePage
      word="Tools"
      scene={{ name: "page", show: "plug" }}
      intro="MCP servers give agents tools, such as search or file access. Once one is connected, choose its tools for each agent."
      action={
        <button type="button" className="pill" onClick={() => openForm(null)}>
          <Plus size={19} strokeWidth={2.4} aria-hidden /> Add server
        </button>
      }
    >
      <div ref={listRef} className="mt-10" aria-busy={servers === null}>
        {loadError ? (
          <LoadError message={loadError} onRetry={() => void load()} />
        ) : servers === null ? (
          Array.from({ length: 2 }, (_, i) => (
            <div key={i} aria-hidden className="space-y-3 border-t border-line-strong py-6">
              <div className="skeleton h-6 w-40" />
              <div className="skeleton h-3 w-72 max-w-full" />
            </div>
          ))
        ) : servers.length === 0 ? (
          <div className="border-t border-line-strong py-10">
            <p className="headline">No servers yet</p>
            <p className="mt-2 max-w-[52ch] text-[17px] leading-relaxed text-ink-soft">
              Agents already search the web without one. Add a server for anything else, such as reading files or
              querying a database.
            </p>
          </div>
        ) : (
          servers.map((server) => {
            const own = tools.filter((tool) => tool.server === server.name);
            const status = statusOf(server.status);
            return (
              <section key={server.name} data-stagger aria-label={server.name} className="border-t border-line-strong py-6">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <h2 className="text-[26px] font-bold leading-tight text-ink">{server.name}</h2>
                  <span className={`status-pill status-pill--${status.tone}`}>{status.label}</span>
                  <div className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void test(server.name)}
                      disabled={testing === server.name}
                      className="btn btn-ghost"
                    >
                      {testing === server.name && <Loader2 size={15} className="animate-spin" aria-hidden />}
                      {testing === server.name ? "Testing" : "Test connection"}
                    </button>
                    <button type="button" onClick={() => openForm(server)} aria-label={`Edit ${server.name}`} title="Edit" className="icon-btn">
                      <Pencil size={18} aria-hidden />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDeleting(server.name);
                        setConfirmOpen(true);
                      }}
                      aria-label={`Delete ${server.name}`}
                      title="Delete"
                      className="icon-btn icon-btn--danger"
                    >
                      <Trash2 size={18} aria-hidden />
                    </button>
                  </div>
                </div>

                <p className="mt-1.5 break-all font-mono text-[14px] text-ink-muted">
                  {server.transport === "stdio" ? [server.command, ...(server.args ?? [])].join(" ") : server.url}
                </p>

                {server.status.startsWith("error") && (
                  <p className="mt-3 break-words rounded-xl bg-status-error-soft px-4 py-3 text-[15px] text-status-error-fg">
                    {server.status.replace(/^error:?\s*/, "") || "The server did not answer."}
                  </p>
                )}

                {own.length > 0 && (
                  <ul aria-label="Tools" className="mt-4 flex flex-wrap gap-2">
                    {own.map((tool) => (
                      <li
                        key={tool.name}
                        title={tool.description}
                        className="flex items-center gap-2 rounded-full bg-accent-soft px-3.5 py-1.5 font-mono text-[13px] text-ink"
                      >
                        {tool.name.split("__").slice(1).join("__")}
                        {!tool.read_only && (
                          <Hand size={15} className="text-status-pending-fg" aria-label="Asks for approval before it runs" />
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })
        )}
      </div>
      {tools.some((tool) => !tool.read_only) && (
        <p className="flex items-center gap-2 border-t border-line-strong pt-5 text-[15px] text-ink-muted">
          <Hand size={16} className="shrink-0 text-status-pending-fg" aria-hidden />
          These tools can change things, so the run pauses for your approval before one is used.
        </p>
      )}

      <McpServerForm
        open={formOpen}
        server={editing}
        onClose={() => setFormOpen(false)}
        onSaved={(saved) => {
          announce(saved.name, saved.status);
          void load();
        }}
      />
      <ConfirmDialog
        open={confirmOpen}
        title={`Delete ${deleting}?`}
        description="Agents that use its tools will lose them."
        confirmLabel="Delete server"
        onClose={() => setConfirmOpen(false)}
        onConfirm={remove}
      />
    </StagePage>
  );
}
