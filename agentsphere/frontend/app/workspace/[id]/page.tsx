import WorkspacePage from "@/components/WorkspacePage";

interface WorkspaceRouteProps {
  params: Promise<{ id: string }>;
}

export default async function WorkspaceRoute({ params }: WorkspaceRouteProps) {
  const { id } = await params;
  return <WorkspacePage initialWorkspaceId={id} />;
}
