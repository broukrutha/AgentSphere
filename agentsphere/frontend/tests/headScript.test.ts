import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_KEY, HEAD_SCRIPT, STORAGE_KEY } from "@/lib/headScript";

afterEach(() => vi.unstubAllGlobals());

function run(options: { saved?: string | null; systemDark?: boolean; reducedMotion?: boolean; blocked?: boolean; path?: string; workspace?: string }) {
  const classes = new Set<string>();
  vi.stubGlobal("document", { documentElement: { classList: classes } });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (options.blocked) throw new Error("denied");
      return (key === STORAGE_KEY ? options.saved : key === ACTIVE_KEY ? options.workspace : null) ?? null;
    },
  });
  vi.stubGlobal("location", { pathname: options.path ?? "/logs" });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("dark") ? !!options.systemDark : !!options.reducedMotion,
  }));
  new Function(HEAD_SCRIPT)();
  return [...classes].sort();
}

describe("HEAD_SCRIPT", () => {
  it("follows the system until a theme is picked", () => {
    expect(run({ systemDark: true })).toEqual(["dark", "motion"]);
    expect(run({ systemDark: false })).toEqual(["motion"]);
    expect(run({ systemDark: true, saved: "light" })).toEqual(["motion"]);
    expect(run({ systemDark: false, saved: "dark" })).toEqual(["dark", "motion"]);
  });

  it("leaves entrances off for reduced motion, and survives blocked storage", () => {
    expect(run({ reducedMotion: true })).toEqual([]);
    expect(run({ systemDark: true, blocked: true })).toEqual(["dark", "motion"]);
  });

  it("marks a first visit only when nothing can be saved for this page", () => {
    expect(run({ path: "/" })).toEqual(["first-visit", "motion"]);
    expect(run({ path: "/", workspace: "ws_1" })).toEqual(["motion"]);
    expect(run({ path: "/workspace/ws_1" })).toEqual(["motion"]);
  });
});
