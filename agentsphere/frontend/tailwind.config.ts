import type { Config } from "tailwindcss";
import typography from "@tailwindcss/typography";

// Every color is a CSS variable (app/globals.css) holding an "r g b" triplet,
// so one class works in both themes and with opacity: bg-accent/20.
const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

const status = (name: string) => ({
  DEFAULT: token(name), // dots, bars, borders
  fg: token(`${name}-fg`), // text: at least 4.5:1 on every surface
  soft: token(`${name}-soft`), // pill and banner backgrounds
});

const config: Config = {
  // Not on .paper: that sheet is light in both themes (app/globals.css).
  darkMode: ["variant", "&:is(.dark *):not(.paper *)"],
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./hooks/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  // Component classes (app/globals.css) whose names are put together at run
  // time, like `status-pill--${tone}`: Tailwind cannot find those by scanning.
  safelist: [
    ...["running", "success", "warning", "error", "idle"].map((tone) => `status-pill--${tone}`),
    ...["groq", "gemini", "other"].map((provider) => `provider-badge--${provider}`),
  ],
  theme: {
    extend: {
      colors: {
        canvas: token("canvas"),
        surface: {
          DEFAULT: token("surface"),
          raised: token("surface-raised"),
          sunken: token("surface-sunken"),
        },
        line: { DEFAULT: token("line"), strong: token("line-strong") },
        ink: { DEFAULT: token("ink"), soft: token("ink-soft"), muted: token("ink-muted") },
        accent: {
          DEFAULT: token("accent"), // fills with white text
          hover: token("accent-hover"),
          fg: token("accent-fg"), // accent-colored text and icons
          soft: token("accent-soft"), // tinted backgrounds
        },
        status: {
          running: status("running"),
          stable: status("stable"),
          pending: status("pending"),
          error: status("error"),
        },
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      fontSize: {
        // Smallest size in the app; body text starts at 13px.
        meta: ["11px", { lineHeight: "16px" }],
      },
      boxShadow: {
        panel: "var(--shadow-panel)",
        float: "var(--shadow-float)",
      },
    },
  },
  // `prose` styles the agents' markdown (headings, lists, tables, quotes).
  plugins: [typography],
};

export default config;
