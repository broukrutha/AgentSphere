import type { Metadata } from "next";
import AgentRegistryPage from "@/components/AgentRegistryPage";

export const metadata: Metadata = { title: "Agent Registry" };

export default function AgentsRoute() {
  return <AgentRegistryPage />;
}
