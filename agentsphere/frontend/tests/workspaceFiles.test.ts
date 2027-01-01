import { describe, expect, it } from "vitest";
import { MAX_FILE_CONTEXT_CHARS, addEntries, addGenerated, fileContextOf, fileSelection, isTextFile, readFiles } from "@/lib/workspaceFiles";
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

  it("replaces an exact path and keeps its selection", () => {
    const merged = addGenerated([{ ...entry("index.html", "v1"), excluded: true }], [
      { path: "index.html", content: "v2", language: "html" },
      { path: "README.md", content: "# Hi", language: "markdown" },
    ]);
    expect(merged.map((e) => [e.path, e.content])).toEqual([["index.html", "v2"], ["README.md", "# Hi"]]);
    expect(merged[0].id).toBe("id-index.html");
    expect(merged[0].excluded).toBe(true);
  });

  it("keeps files with the same basename in different folders distinct", () => {
    const all = addGenerated([entry("index.html", "root")], [
      { path: "a/index.html", content: "a", language: "html" },
      { path: "b/index.html", content: "b", language: "html" },
    ]);
    expect(all.map((file) => file.content)).toEqual(["root", "a", "b"]);
    expect(new Set(all.map((file) => file.id)).size).toBe(3);
  });

  it("counts headers and separators and sends only the checked text", () => {
    const files = [entry("a.txt", "hello"), entry("logo.png"), { ...entry("secret", "hidden"), excluded: true }, entry("b", "🌿")];
    const context = fileContextOf(files);
    expect(context).toBe("--- a.txt ---\nhello\n\n--- b ---\n🌿");
    expect(fileSelection(files)).toEqual({ count: 2, chars: context.length, overLimit: false });
  });

  it("blocks over-budget prompts instead of silently truncating files", () => {
    const exact = entry("a", "x".repeat(MAX_FILE_CONTEXT_CHARS - "--- a ---\n".length));
    expect(fileContextOf([exact])).toHaveLength(MAX_FILE_CONTEXT_CHARS);
    expect(fileSelection([exact, entry("b", "1")]).overLimit).toBe(true);
    expect(() => fileContextOf([exact, entry("b", "1")])).toThrow(RangeError);
  });

  it("does not send secrets, binary data or unreadable files by default", async () => {
    const broken = new File(["x"], "bad.txt");
    broken.text = async () => { throw Error("unavailable"); };
    const files = await readFiles([
      new File(["token"], ".env.production"), new File(["x\0y"], "data.csv"),
      new File(["a".repeat(MAX_FILE_CONTEXT_CHARS * 4 + 1)], "huge.txt"),
      broken, new File(["source"], "ok.java"),
    ]);
    expect(files[0].excluded).toBe(true);
    expect(files.slice(1, 4).every((file) => file.unavailable)).toBe(true);
    expect(fileContextOf(files)).toBe("--- ok.java ---\nsource");
  });
});

it("does not silently include a previously unchecked file when replacing it", () => {
  const files = addEntries([{ ...entry("notes.txt", "v1"), excluded: true }], [entry("notes.txt", "v2")]);
  expect(files[0].content).toBe("v2");
  expect(fileContextOf(files)).toBe("");
});
