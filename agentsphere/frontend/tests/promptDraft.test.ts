import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACTIVE_KEY } from "@/lib/headScript";
import { draftIds, forgetWorkspace, lastWorkspace, loadDraft, rememberWorkspace, storeDraft } from "@/lib/promptDraft";

function testStorage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (i: number) => Array.from(values.keys())[i] ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  };
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", testStorage());
  vi.stubGlobal("localStorage", testStorage());
  vi.stubGlobal("window", { localStorage, sessionStorage });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps drafts isolated by workspace and away from persistent storage", () => {
  const draft = { text: "  Compare\n  these 🌿", target: "coder", reviewFiles: true, fileContext: "never save this" };
  storeDraft("one", draft);
  storeDraft("two", { text: "Second" });
  expect(loadDraft("one")).toEqual({ text: draft.text, target: "coder", reviewFiles: true });
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toContain("never save this");
  expect(localStorage.length).toBe(0);
  expect(draftIds()).toEqual(["one", "two"]);
  storeDraft("two", { text: "   " });
  expect(draftIds()).toEqual(["one"]);
  storeDraft("one");
  expect(loadDraft("one")).toBeUndefined();
});

it("remembers the open workspace per tab and forgets it when deleted", () => {
  rememberWorkspace("one");
  storeDraft("one", { text: "First" });
  localStorage.setItem(ACTIVE_KEY, "two");
  expect(lastWorkspace()).toBe("one");
  forgetWorkspace("one");
  expect(lastWorkspace()).toBe("two");
  expect(draftIds()).toEqual([]);
  forgetWorkspace("two");
  expect(lastWorkspace()).toBeNull();
});

it("ignores broken drafts and removes stale text on an unsuccessful save", () => {
  storeDraft("one", { text: "First" });
  const key = sessionStorage.key(0)!;
  sessionStorage.setItem(key, "not JSON");
  expect(loadDraft("one")).toBeUndefined();
  sessionStorage.setItem(key, '{"text":42}');
  expect(loadDraft("one")).toBeUndefined();
  storeDraft("one", { text: "Earlier" });
  vi.mocked(sessionStorage.setItem).mockImplementation(() => { throw Error("quota"); });
  expect(storeDraft("one", { text: "Latest" })).toBe(false);
  expect(loadDraft("one")).toBeUndefined();
});

it("does not break the editor when browser storage is disabled", () => {
  vi.stubGlobal("sessionStorage", undefined);
  vi.stubGlobal("localStorage", undefined);
  expect(loadDraft("one")).toBeUndefined();
  expect(storeDraft("one", { text: "Offline" })).toBe(false);
  expect(draftIds()).toEqual([]);
  expect(() => rememberWorkspace("one")).not.toThrow();
});
