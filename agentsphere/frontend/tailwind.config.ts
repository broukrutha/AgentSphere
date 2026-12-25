import type { Config } from "tailwindcss";
import typography from "@tailwindcss/typography";

const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./hooks/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        canvas: "#f5f6fa",
        panel: "#ffffff",
        card: "#ffffff",
        border: "#e4e6f0",
        accent: {
          DEFAULT: "#7c3aed",
          soft: "#a78bfa",
          surface: "#ede9fe",
          strong: "#6d28d9",
          dim: "#5b21b6",
        },
        status: {
          running: "#7c3aed",
          stable: "#10b981",
          pending: "#d97706",
          error: "#ef4444",
        },
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      boxShadow: {
        glow: "0 6px 16px -6px rgba(124, 58, 237, 0.45)",
        card: "0 1px 2px rgba(15, 23, 42, 0.04), 0 14px 32px -18px rgba(15, 23, 42, 0.24), 0 6px 18px -14px rgba(76, 29, 149, 0.12)",
      },
      keyframes: {
        pulseDot: {
          "0%, 100%": { opacity: "1", boxShadow: "0 0 0 0 rgba(16,185,129,0.55)" },
          "50%": { opacity: "0.7", boxShadow: "0 0 0 6px rgba(16,185,129,0)" },
        },
        pulseRing: {
          "0%": { boxShadow: "0 0 0 0 rgba(124, 58, 237, 0.45)" },
          "70%": { boxShadow: "0 0 0 10px rgba(124, 58, 237, 0)" },
          "100%": { boxShadow: "0 0 0 0 rgba(124, 58, 237, 0)" },
        },
      },
      animation: {
        "pulse-dot": "pulseDot 2s ease-in-out infinite",
        "pulse-ring": "pulseRing 1.6s ease-out infinite",
      },
    },
  },
  // `prose` styles the agents' markdown (headings, lists, tables, quotes).
  plugins: [typography],
};

export default config;
