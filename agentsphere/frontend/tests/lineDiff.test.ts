import { expect, it } from "vitest";
import { lineChanges } from "@/lib/lineDiff";

it("uses the saved version as the baseline and numbers both sides separately", () => {
  const changes = lineChanges("a\nold\nz", "a\nnew\nextra\nz");
  expect(changes).toMatchObject({ added: 2, removed: 1 });
  expect(changes?.rows).toEqual([
    { kind: "context", saved: 1, current: 1, text: "a" },
    { kind: "removed", saved: 2, text: "old" },
    { kind: "added", current: 2, text: "new" },
    { kind: "added", current: 3, text: "extra" },
    { kind: "context", saved: 3, current: 4, text: "z" },
  ]);
});

it("retains blank lines, spacing and Unicode including a fully deleted file", () => {
  const changes = lineChanges("", "  🌻\n\n\t");
  expect(changes).toMatchObject({ added: 3, removed: 0, rows: [{ text: "  🌻" }, { text: "" }, { text: "\t" }] });
  expect(lineChanges("hello\n", "")).toMatchObject({ added: 0, removed: 1, rows: [{ saved: 1, text: "hello" }] });
  expect(lineChanges("", "")).toEqual({ added: 0, removed: 0, rows: [] });
});

it("makes newline-only edits visible", () => {
  expect(lineChanges("a\r\n", "a\n")?.rows).toMatchObject([
    { kind: "removed", text: "a", ending: "CRLF" }, { kind: "added", text: "a" },
  ]);
  expect(lineChanges("a", "a\n")?.rows[0]).toMatchObject({ text: "a", ending: "No final newline" });
});

it("folds long unchanged ranges and keeps context and line numbers around each edit", () => {
  const lines = Array.from({ length: 100 }, (_, i) => String(i + 1));
  const changes = lineChanges(lines.join("\n"), lines.map((n) => n === "21" || n === "81" ? "*" : n).join("\n"))!;
  expect(changes.rows.filter((row) => row.kind === "gap")).toEqual([
    { kind: "gap", count: 17 }, { kind: "gap", count: 53 }, { kind: "gap", count: 16 },
  ]);
  expect(changes.rows[1]).toMatchObject({ current: 18, saved: 18, text: "18" });
  expect(changes.rows.at(-2)).toMatchObject({ current: 84, saved: 84, text: "84" });
  expect(changes.rows.filter((row) => row.kind === "added")).toMatchObject([{ current: 21 }, { current: 81 }]);
});

it("falls back to full sources for oversized inputs and costly rewrites", () => {
  expect(lineChanges("x".repeat(400_001), "b")).toBeUndefined();
  expect(lineChanges("a\n".repeat(10_001), "b")).toBeUndefined();
  expect(lineChanges("old\n".repeat(450), "new\n".repeat(450))).toBeUndefined();
});
