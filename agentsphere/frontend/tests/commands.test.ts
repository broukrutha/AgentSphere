import { describe, expect, it } from "vitest";
import { agentLabel, agentRole, baseAgentId } from "@/lib/agents";
import { filterCommands, type Command } from "@/lib/commands";

const commands: Command[] = [
  { id: "new", group: "Actions", title: "New workspace", keywords: "create" },
  { id: "logs", group: "Pages", title: "Logs", keywords: "telemetry errors" },
  { id: "mcp", group: "Pages", title: "MCP Servers", hint: "Tool integrations" },
  { id: "w1", group: "Workspaces", title: "Landing page for Pulse" },
];
const ids = (query: string) => filterCommands(commands, query).map((c) => c.id);

describe("filterCommands", () => {
  it("lists everything without a query", () => {
    expect(ids("  ")).toEqual(["new", "logs", "mcp", "w1"]);
  });

  it("matches titles, hints and keywords in any case", () => {
    expect(ids("LOG")).toContain("logs");
    expect(ids("telemetry")).toEqual(["logs"]);
    expect(ids("tool")).toEqual(["mcp"]);
  });

  it("needs every word, in any order", () => {
    expect(ids("pulse landing")).toEqual(["w1"]);
    expect(ids("landing logs")).toEqual([]);
  });
});

describe("agents", () => {
  it("names agents the way people write them", () => {
    expect(agentLabel("qa_reviewer")).toBe("QA Reviewer");
    expect(agentLabel("coder__1")).toBe("Coder");
    expect(agentLabel("my_custom_agent")).toBe("My Custom Agent");
    expect(agentRole("coder__2")).toBe(agentRole("coder"));
    expect(baseAgentId("web_researcher__3")).toBe("web_researcher");
  });
});
