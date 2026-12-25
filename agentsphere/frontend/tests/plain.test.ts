import { describe, expect, it } from "vitest";
import { openingOf, tailOf } from "@/lib/plain";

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
