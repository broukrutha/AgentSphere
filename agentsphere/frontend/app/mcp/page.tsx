import type { Metadata } from "next";
import McpServersPage from "@/components/McpServersPage";

export const metadata: Metadata = { title: "MCP Servers" };

export default function McpRoute() {
  return <McpServersPage />;
}
