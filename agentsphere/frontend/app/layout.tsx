import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import AppShell from "@/components/AppShell";
import { HEAD_SCRIPT } from "@/lib/headScript";
// Before the utilities, so a class on an element can still override it.
import "./shell.css";
import "./workspace.css";
import "./run.css";
import "./globals.css";

const sans = Geist({ subsets: ["latin"], variable: "--font-sans", display: "swap" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap", preload: false });

export const metadata: Metadata = {
  title: { default: "AgentSphere — Explainable AI Workspace", template: "%s · AgentSphere" },
  description:
    "AgentSphere is an explainable AI workspace dashboard for orchestrating and observing agent execution in real time.",
};

export const viewport: Viewport = {
  // The browser's own bars match the start screen.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#111318" },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // suppressHydrationWarning: the inline script below adds the "dark" and
    // "motion" classes to <html> before React hydrates, which is intentional.
    <html
      lang="en"
      className={`${sans.variable} ${mono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: HEAD_SCRIPT }} />
      </head>
      <body className="bg-canvas font-sans text-ink antialiased">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
