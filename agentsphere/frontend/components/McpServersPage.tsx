"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { Hand, Loader2, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import LoadError from "@/components/LoadError";
import type { McpServer } from "@/components/McpServerForm";
import PageHeader from "@/components/PageHeader";
import PageNav from "@/components/PageNav";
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
    <main className="app-canvas p-3 sm:p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <PageHeader
          title="MCP Servers"
          description="Servers that give agents tools, such as search or file access. Once one is connected, choose its tools for each agent in the Agent Registry."
        >
          <button type="button" className="btn btn-primary" onClick={() => openForm(null)}>
            <Plus size={16} aria-hidden /> Add server
          </button>
        </PageHeader>

        <div ref={listRef} data-reveal="up" className="space-y-3" aria-busy={servers === null}>
          {loadError ? (
            <div className="panel">
              <LoadError message={loadError} onRetry={() => void load()} />
            </div>
          ) : servers === null ? (
            Array.from({ length: 2 }, (_, i) => (
              <div key={i} aria-hidden className="panel space-y-3 p-5">
                <div className="skeleton h-4 w-32" />
                <div className="skeleton h-3 w-72 max-w-full" />
                <div className="skeleton h-3 w-48" />
              </div>
            ))
          ) : servers.length === 0 ? (
            <div className="panel flex flex-col items-center gap-3 px-6 py-14 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-accent-soft text-accent-fg">
                <Plug size={18} aria-hidden />
              </div>
              <p className="max-w-[46ch] text-[13px] leading-relaxed text-ink-soft">
                No servers yet. Agents already search the web without one; add a server for anything else, such as reading
                files or querying a database.
              </p>
              <button type="button" onClick={() => openForm(null)} className="btn btn-primary">
                Add server
              </button>
            </div>
          ) : (
            servers.map((server) => {
              const own = tools.filter((tool) => tool.server === server.name);
              const status = statusOf(server.status);
              return (
                <section key={server.name} data-stagger aria-label={server.name} className="panel p-4 sm:p-5">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <h2 className="font-mono text-[15px] font-semibold text-ink">{server.name}</h2>
                    <span className={`status-pill status-pill--${status.tone}`}>{status.label}</span>
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void test(server.name)}
                        disabled={testing === server.name}
                        className="btn btn-sm btn-ghost"
                      >
                        {testing === server.name && <Loader2 size={12} className="animate-spin" aria-hidden />}
                        {testing === server.name ? "Testing" : "Test connection"}
                      </button>
                      <button type="button" onClick={() => openForm(server)} aria-label={`Edit ${server.name}`} title="Edit" className="icon-btn">
                        <Pencil size={14} aria-hidden />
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
                        <Trash2 size={14} aria-hidden />
                      </button>
                    </div>
                  </div>

                  <p className="mt-2 break-all font-mono text-xs text-ink-muted">
                    {server.transport === "stdio" ? [server.command, ...(server.args ?? [])].join(" ") : server.url}
                  </p>

                  {server.status.startsWith("error") && (
                    <p className="mt-3 break-words rounded-lg bg-status-error-soft px-3 py-2 text-[13px] text-status-error-fg">
                      {server.status.replace(/^error:?\s*/, "") || "The server did not answer."}
                    </p>
                  )}

                  {own.length > 0 && (
                    <ul aria-label="Tools" className="mt-3.5 flex flex-wrap gap-1.5 border-t border-line pt-3.5">
                      {own.map((tool) => (
                        <li
                          key={tool.name}
                          title={tool.description}
                          className="flex items-center gap-1.5 rounded-md bg-surface-sunken px-2 py-1 font-mono text-xs text-ink-soft"
                        >
                          {tool.name.split("__").slice(1).join("__")}
                          {!tool.read_only && (
                            <Hand size={12} className="text-status-pending-fg" aria-label="Asks for approval before it runs" />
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
          <p className="mt-3 flex items-center gap-1.5 px-1 text-xs text-ink-muted">
            <Hand size={12} className="text-status-pending-fg" aria-hidden />
            These tools can change things, so the run pauses for your approval before one is used.
          </p>
        )}
      </div>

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
    </main>
  );
}
