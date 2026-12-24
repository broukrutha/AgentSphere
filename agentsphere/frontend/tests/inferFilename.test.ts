import { describe, expect, it } from "vitest";
import { inferFilename, parseFinalArtifact, stripCodeFence } from "@/lib/inferFilename";

const F = "```";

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

  it("defaults the language to text and normalises backslashes", () => {
    const files = parseFinalArtifact(`### docs\\notes.txt\n${F}\nplain\n${F}`);
    expect(files).toEqual([{ path: "docs/notes.txt", content: "plain", language: "text" }]);
  });

  it("handles CRLF line endings", () => {
    const files = parseFinalArtifact(`### a.md\r\n${F}markdown\r\n# T\r\n${F}`);
    expect(files[0]).toMatchObject({ path: "a.md", content: "# T" });
  });

  it.each(["/etc/passwd", "../secret.txt", "a/../../b.txt"])("rejects unsafe path %s", (path) => {
    expect(parseFinalArtifact(`### ${path}\n${F}\nx\n${F}`)).toEqual([]);
  });

  it("returns nothing for free-form prose", () => {
    expect(parseFinalArtifact("Just some notes, no files.")).toEqual([]);
  });
});

describe("inferFilename", () => {
  it("prefers the fence language", () => {
    expect(inferFilename("Data Analyst", `${F}python\nx=1\n${F}`)).toEqual({
      filename: "data_analyst.py", language: "python", isCode: true,
    });
  });

  it("keeps a label that already is a filename", () => {
    expect(inferFilename("styles.css", "body{}")).toEqual({
      filename: "styles.css", language: "css", isCode: true,
    });
  });

  it("falls back to role hints", () => {
    expect(inferFilename("Database schema", "CREATE TABLE")).toMatchObject({ filename: "schema.sql" });
    expect(inferFilename("Frontend component", "...")).toMatchObject({ filename: "component.tsx" });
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
  it("unwraps a single fenced block", () => {
    expect(stripCodeFence(`${F}ts\nconst a = 1;\n${F}`)).toBe("const a = 1;");
  });

  it("leaves other content alone", () => {
    expect(stripCodeFence("intro\n```ts\nx\n```")).toBe("intro\n```ts\nx\n```");
  });
});
