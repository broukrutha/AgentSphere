import { describe, expect, it } from "vitest";
import { openingOf, tailOf, taskText, withoutHalfTable } from "@/lib/plain";

describe("taskText", () => {
  it("keeps the entire objective and removes only the default instructions", () => {
    const task = "Complete the coder specialist responsibility for this objective. Return only that specialist's deliverable.\n\nObjective:\nBuild a site\nInclude a form.";
    expect(taskText("coder", task)).toBe("Build a site\nInclude a form.");
    expect(taskText("strategist", task)).toBe(task);
  });

  it("keeps specialist instructions unchanged and handles an absent task", () => {
    expect(taskText("coder", "Review this objective:\nFix the form")).toBe("Review this objective:\nFix the form");
    expect(taskText("coder")).toBe("");
  });
});

describe("tailOf", () => {
  it("takes markdown marks out of prose", () => {
    expect(tailOf("# Plan\n\n- **First** step\n- see [docs](https://a.b)").text).toBe("Plan\n\n• First step\n• see docs");
  });

  it("keeps code as it is while a fence is open", () => {
    const { text, code } = tailOf("Here it is:\n```html\n<b>**x**</b>\n# not a heading");
    expect(code).toBe(true);
    expect(text).toContain("<b>**x**</b>\n# not a heading");
    expect(text).not.toContain("```");
  });

  it("cuts long text at a line", () => {
    const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const { text } = tailOf(long, 100);
    expect(text.length).toBeLessThanOrEqual(100);
    expect(text.startsWith("line ")).toBe(true);
    expect(text.endsWith("line 199")).toBe(true);
  });
});

describe("a table that is being written", () => {
  const TABLE = "Speeds:\n\n| Model | Fast |\n|---|---|\n| Llama | yes |";

  it("never shows loose bars, whatever has arrived so far", () => {
    for (let end = 9; end <= TABLE.length; end++) {
      const shown = withoutHalfTable(TABLE.slice(0, end));
      expect(TABLE.startsWith(shown)).toBe(true);
      const rows = shown.split("\n").filter((line) => line.startsWith("|"));
      expect(rows.length).not.toBe(1);
      expect(rows.every((row) => row.endsWith("|"))).toBe(true);
      expect(tailOf(TABLE.slice(0, end)).text).not.toContain("|");
    }
    expect(withoutHalfTable(TABLE)).toBe(TABLE);
    expect(tailOf(TABLE).text).toBe("Speeds:\n\nModel · Fast\nLlama · yes");
  });

  it("leaves code with bars alone", () => {
    expect(withoutHalfTable("```\n| x")).toBe("```\n| x");
    expect(withoutHalfTable("a | b")).toBe("a | b");
  });
});

describe("openingOf", () => {
  it("opens a coding answer with its code", () => {
    expect(openingOf("```html\n<main>\n</main>\n```")).toEqual({ text: "<main>\n</main>", code: true });
    expect(openingOf("<!DOCTYPE html>\n<html></html>").code).toBe(true);
  });

  it("opens prose without its marks, cut at a word", () => {
    const { text, code } = openingOf(`## Findings\n\n${"word ".repeat(400)}`, 60);
    expect(code).toBe(false);
    expect(text.startsWith("Findings\n\nword")).toBe(true);
    expect(text.endsWith("word")).toBe(true);
  });
});
