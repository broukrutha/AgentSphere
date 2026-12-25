import { describe, expect, it } from "vitest";
import { MAX_FILE_CONTEXT_CHARS, addEntries, addGenerated, fileContextOf, isTextFile } from "@/lib/workspaceFiles";
import type { WorkspaceEntry } from "@/lib/types";

const entry = (path: string, content?: string): WorkspaceEntry => ({
  id: `id-${path}`,
  name: path.split("/").pop()!,
  path,
  kind: "file",
  content,
});

describe("isTextFile", () => {
  it.each([
    ["notes.MD", "", true],
    ["data", "application/json", true],
    ["feed", "application/atom+xml", true],
    ["photo.png", "image/png", false],
    ["archive.zip", "application/zip", false],
  ])("%s (%s) -> %s", (name, type, expected) => {
    expect(isTextFile({ name, type })).toBe(expected);
  });
});

describe("workspace files", () => {
  it("replaces a file that is added again", () => {
    const merged = addEntries([entry("a.txt", "old"), entry("b.txt", "b")], [entry("a.txt", "new")]);
    expect(merged.map((e) => [e.path, e.content])).toEqual([["a.txt", "new"], ["b.txt", "b"]]);
  });

  it("treats a generated file with a known name as its new version", () => {
    const merged = addGenerated([entry("site/index.html", "v1")], [
      { path: "index.html", content: "v2", language: "html" },
      { path: "README.md", content: "# Hi", language: "markdown" },
    ]);
    expect(merged.map((e) => [e.path, e.content])).toEqual([["index.html", "v2"], ["README.md", "# Hi"]]);
    expect(merged[0].id).toBe("id-site/index.html");
  });

  it("sends only readable files, and says when it had to cut", () => {
    expect(fileContextOf([entry("a.txt", "hello"), entry("logo.png")])).toBe("--- a.txt ---\nhello");
    const long = fileContextOf([entry("big.txt", "x".repeat(MAX_FILE_CONTEXT_CHARS + 10))]);
    expect(long).toContain("file context truncated");
    expect(long.length).toBeLessThan(MAX_FILE_CONTEXT_CHARS + 200);
  });
});
