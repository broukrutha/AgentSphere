import type { Metadata } from "next";
import WorkspacesDashboard from "@/components/WorkspacesDashboard";

export const metadata: Metadata = { title: "Workspaces" };

export default function WorkspacesPage() {
  return <WorkspacesDashboard />;
}
