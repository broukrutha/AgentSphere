import type { Metadata, Viewport } from "next";
import { Archivo, JetBrains_Mono } from "next/font/google";
import AppShell from "@/components/AppShell";
import { HEAD_SCRIPT } from "@/lib/headScript";
// Before the utilities, so a class on an element can still override it.
import "./stage.css";
import "./workspace.css";
import "./globals.css";

// One variable file: every weight, and the width axis the giant words run on.
const archivo = Archivo({
  subsets: ["latin"],
  axes: ["wdth"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-mono",
  display: "swap",
  // Only the details use it, so it does not compete with the first paint.
  preload: false,
});

export const metadata: Metadata = {
  title: { default: "AgentSphere — Explainable AI Workspace", template: "%s · AgentSphere" },
  description:
    "AgentSphere is an explainable AI workspace dashboard for orchestrating and observing agent execution in real time.",
};

export const viewport: Viewport = {
  // The browser's own bars match the start screen.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#faf9ff" },
    { media: "(prefers-color-scheme: dark)", color: "#100c20" },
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
      className={`${archivo.variable} ${jetbrainsMono.variable}`}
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
