import type { Metadata } from "next";
import LogsPage from "@/components/LogsPage";

export const metadata: Metadata = { title: "Logs" };

export default function LogsRoute() {
  return <LogsPage />;
}
