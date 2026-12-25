import { describe, expect, it } from "vitest";
import { inferFilename, parseFinalArtifact, stripCodeFence } from "@/lib/inferFilename";

const F = "```";
const F4 = "````";

describe("parseFinalArtifact", () => {
  it("parses every ### file block the merger emits", () => {
    const artifact = [
      "### index.html", `${F}html`, "<h1>Hi</h1>", F, "",
      "### src/app.py", `${F}python`, "print('x')", "print('y')", F,
    ].join("\n");
    expect(parseFinalArtifact(artifact)).toEqual([
      { path: "index.html", content: "<h1>Hi</h1>", language: "html" },
      { path: "src/app.py", content: "print('x')\nprint('y')", language: "python" },
    ]);
  });

  it("handles 4-backtick outer fences containing nested 3-backtick blocks", () => {
    const artifact = [
      "### README.md",
      `${F4}markdown`,
      "# Guide",
      `${F}js`,
      "console.log('hi');",
      F,
      "### not_a_file.py",
      `${F}python`,
      "print('nested')",
      F,
      F4,
      "### app.ts",
      `${F}ts`,
      "export const ok = true;",
      F,
    ].join("\n");
    expect(parseFinalArtifact(artifact)).toEqual([
      {
        path: "README.md",
        language: "markdown",
        content: [
          "# Guide",
          `${F}js`,
          "console.log('hi');",
          F,
          "### not_a_file.py",
          `${F}python`,
          "print('nested')",
          F,
        ].join("\n"),
      },
      { path: "app.ts", content: "export const ok = true;", language: "ts" },
    ]);
  });

  it("supports tilde fences and empty files", () => {
    const artifact = [
      "### empty.txt",
      F,
      F,
      "### script.sh",
      "~~~bash",
      "echo ok",
      "~~~",
    ].join("\n");
    expect(parseFinalArtifact(artifact)).toEqual([
      { path: "empty.txt", content: "", language: "text" },
      { path: "script.sh", content: "echo ok", language: "bash" },
    ]);
  });

  it("deduplicates duplicate paths case-insensitively keeping the latest block", () => {
    const artifact = [
      "### src/App.ts", `${F}ts`, "export const v = 1;", F,
      "### src/app.ts", `${F}ts`, "export const v = 2;", F,
    ].join("\n");
    expect(parseFinalArtifact(artifact)).toEqual([
      { path: "src/app.ts", content: "export const v = 2;", language: "ts" },
    ]);
  });

  it("defaults the language to text and normalises backslashes", () => {
    const files = parseFinalArtifact(`### docs\\notes.txt\n${F}\nplain\n${F}`);
    expect(files).toEqual([{ path: "docs/notes.txt", content: "plain", language: "text" }]);
  });

  it("handles CRLF line endings", () => {
    const files = parseFinalArtifact(`### a.md\r\n${F}markdown\r\n# T\r\n${F}`);
    expect(files[0]).toMatchObject({ path: "a.md", content: "# T" });
  });

  it.each([
    "/etc/passwd",
    "\\etc\\passwd",
    "../secret.txt",
    "a/../../b.txt",
    "C:/win.py",
    "C:\\win.py",
    "a\x00.py",
    "%2e%2e/secret.txt",
    "a%2fb.txt",
    "a%5cb.txt",
    "./a.txt",
    "a//b.txt",
    "dir/",
    "file.py.",
    "dir./file.py",
  ])("rejects unsafe path %j", (path) => {
    expect(parseFinalArtifact(`### ${path}\n${F}\nx\n${F}`)).toEqual([]);
  });

  it("returns nothing for free-form prose", () => {
    expect(parseFinalArtifact("Just some notes, no files.")).toEqual([]);
  });
});

describe("inferFilename", () => {
  it("prefers the fence language when the whole content is a single fenced block", () => {
    expect(inferFilename("Data Analyst", `${F}python\nx=1\n${F}`)).toEqual({
      filename: "data_analyst.py", language: "python", isCode: true,
    });
  });

  it("does not classify prose containing an example snippet as code", () => {
    const report = `# Research Report\n\nHere is a sample payload:\n\n${F}json\n{"ok": true}\n${F}\n\nConclusion.`;
    expect(inferFilename("Researcher", report)).toEqual({
      filename: "researcher.md", language: "markdown", isCode: false,
    });
  });

  it("keeps explicit extensions (including non-code) before LABEL_HINTS", () => {
    expect(inferFilename("styles.css", "body{}")).toEqual({
      filename: "styles.css", language: "css", isCode: true,
    });
    expect(inferFilename("api_guide.md", "API docs")).toEqual({
      filename: "api_guide.md", language: "markdown", isCode: false,
    });
    expect(inferFilename("react_icon.svg", "<svg></svg>")).toEqual({
      filename: "react_icon.svg", language: "svg", isCode: true,
    });
    expect(inferFilename("config.yaml", "key: val")).toEqual({
      filename: "config.yaml", language: "yaml", isCode: true,
    });
    expect(inferFilename("notes.txt", "plain")).toEqual({
      filename: "notes.txt", language: "text", isCode: false,
    });
  });

  it("falls back to role hints with word boundaries", () => {
    expect(inferFilename("Database schema", "CREATE TABLE")).toMatchObject({ filename: "schema.sql" });
    expect(inferFilename("Frontend component", "...")).toMatchObject({ filename: "component.tsx" });
    expect(inferFilename("Guide", "docs")).toEqual({ filename: "guide.md", language: "markdown", isCode: false });
    expect(inferFilename("Specialist", "notes")).toEqual({ filename: "specialist.md", language: "markdown", isCode: false });
    expect(inferFilename("Capital", "report")).toEqual({ filename: "capital.md", language: "markdown", isCode: false });
    expect(inferFilename("Latest", "summary")).toEqual({ filename: "latest.md", language: "markdown", isCode: false });
  });

  it("treats everything else as markdown", () => {
    expect(inferFilename("Strategist", "A plan")).toEqual({
      filename: "strategist.md", language: "markdown", isCode: false,
    });
    expect(inferFilename("!!!", "x").filename).toBe("output.md");
  });

  it("ignores an unknown fence language", () => {
    expect(inferFilename("Notes", `${F}mermaid\ngraph\n${F}`).filename).toBe("notes.md");
  });
});

describe("stripCodeFence", () => {
  it("unwraps a single fenced block including CRLF and special language names", () => {
    expect(stripCodeFence(`${F}ts\nconst a = 1;\n${F}`)).toBe("const a = 1;");
    expect(stripCodeFence(`${F}c++\r\nint x = 1;\r\n${F}\r\n`)).toBe("int x = 1;");
    expect(stripCodeFence(`${F}c#\nvar x = 1;\n${F}`)).toBe("var x = 1;");
    expect(stripCodeFence(`${F}objective-c\nint x = 1;\n${F}`)).toBe("int x = 1;");
    expect(stripCodeFence(`${F4}md\n${F}js\nx\n${F}\n${F4}`)).toBe(`${F}js\nx\n${F}`);
  });

  it("leaves prose or multiple fenced blocks alone", () => {
    expect(stripCodeFence("intro\n```ts\nx\n```")).toBe("intro\n```ts\nx\n```");
    expect(stripCodeFence(`${F}ts\na\n${F}\n\n${F}ts\nb\n${F}`)).toBe(`${F}ts\na\n${F}\n\n${F}ts\nb\n${F}`);
  });
});
