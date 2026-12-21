import { describe, expect, it } from "vitest";
import { inferFilename, isSafeRelativePath, parseFinalArtifact, stripCodeFence } from "@/lib/inferFilename";

describe("parseFinalArtifact", () => {
  it("parses the merger's ### name + fenced block format", () => {
    const artifact = [
      "### src/app.py",
      "```python",
      "print('hi')",
      "```",
      "",
      "### README.md",
      "```markdown",
      "# Title",
      "```",
    ].join("\n");
    expect(parseFinalArtifact(artifact)).toEqual([
      { path: "src/app.py", content: "print('hi')", language: "python" },
      { path: "README.md", content: "# Title", language: "markdown" },
    ]);
  });

  it("normalises backslashes and defaults the language", () => {
    const files = parseFinalArtifact("### src\\lib\\x.ts\n```\nexport {};\n```");
    expect(files).toEqual([{ path: "src/lib/x.ts", content: "export {};", language: "text" }]);
  });

  it("handles CRLF line endings", () => {
    expect(parseFinalArtifact("### a.txt\r\n```text\r\nhello\r\n```")).toHaveLength(1);
  });

  it.each(["../evil.sh", "/etc/passwd", "a/../../b", "C:/win.ini", "nul.txt", "dir/con", "bad\u0001name"])(
    "drops unsafe path %s",
    (path) => {
      expect(parseFinalArtifact(`### ${path}\n\`\`\`text\nx\n\`\`\``)).toEqual([]);
    }
  );

  it("returns nothing for prose", () => {
    expect(parseFinalArtifact("Just some text, no files.")).toEqual([]);
  });
});

describe("isSafeRelativePath", () => {
  it("accepts ordinary relative paths", () => {
    expect(isSafeRelativePath("src/components/App.tsx")).toBe(true);
    expect(isSafeRelativePath("./README.md")).toBe(true);
  });

  it("rejects trailing dots/spaces and very deep paths", () => {
    expect(isSafeRelativePath("name.")).toBe(false);
    expect(isSafeRelativePath("dir /x")).toBe(false);
    expect(isSafeRelativePath(`${"a/".repeat(20)}x`)).toBe(false);
  });
});

describe("inferFilename", () => {
  it("uses the fence language first", () => {
    expect(inferFilename("Coder", "```python\nx = 1\n```")).toEqual({
      filename: "coder.py",
      language: "python",
      isCode: true,
    });
  });

  it("uses a filename label's extension", () => {
    expect(inferFilename("main.ts", "const a = 1")).toEqual({
      filename: "main.ts",
      language: "typescript",
      isCode: true,
    });
  });

  it("falls back to role hints, then markdown", () => {
    expect(inferFilename("Database Schema", "plain").filename).toBe("schema.sql");
    expect(inferFilename("Strategist", "# Plan")).toEqual({
      filename: "strategist.md",
      language: "markdown",
      isCode: false,
    });
  });

  it("slugifies odd labels", () => {
    expect(inferFilename("!!!", "text").filename).toBe("output.md");
  });
});

describe("stripCodeFence", () => {
  it("removes one wrapping fence", () => {
    expect(stripCodeFence("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  });

  it("leaves other content alone", () => {
    expect(stripCodeFence("no fence")).toBe("no fence");
  });
});
