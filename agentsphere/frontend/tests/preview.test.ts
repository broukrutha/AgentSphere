import { describe, expect, it } from "vitest";
import { ext, inlineAssets, kindOf, parseCsv, resolve, type PreviewFile } from "@/lib/preview";

const file = (path: string, content = "", language = "text"): PreviewFile => ({ path, content, language });

describe("kindOf", () => {
  it.each([
    ["index.html", "html"], ["page.HTM", "html"], ["logo.svg", "svg"], ["README.md", "markdown"],
    ["data.csv", "csv"], ["data.tsv", "csv"], ["package.json", "json"], ["main.py", "none"],
  ])("%s -> %s", (path, kind) => {
    expect(kindOf(file(path))).toBe(kind);
  });

  it("uses the language or content when the extension says nothing", () => {
    expect(kindOf(file("output", "", "html"))).toBe("html");
    expect(kindOf(file("output", "", "markdown"))).toBe("markdown");
    expect(kindOf(file("page", "  <!DOCTYPE html><html></html>"))).toBe("html");
  });

  it("ext lowercases the last extension", () => {
    expect(ext("a/b.Tar.GZ")).toBe("gz");
  });
});

describe("resolve", () => {
  const files = [file("site/css/style.css"), file("app.js")];
  it("finds a sibling by relative path, suffix or basename", () => {
    expect(resolve(files, "./css/style.css?v=2")?.path).toBe("site/css/style.css");
    expect(resolve(files, "/app.js#x")?.path).toBe("app.js");
    expect(resolve(files, "missing.js")).toBeUndefined();
  });
});

describe("inlineAssets", () => {
  const files = [file("style.css", "body{color:red}"), file("app.js", "if (a) { b('</script>'); }")];

  it("inlines local CSS and JS so the sandboxed iframe can render them", () => {
    const html = '<link rel="stylesheet" href="style.css"><script src="app.js"></script>';
    const out = inlineAssets(html, files);
    expect(out).toContain("<style>\nbody{color:red}\n</style>");
    expect(out).toContain("<script>\nif (a) { b('<\\/script>'); }\n</script>");
    expect(out).not.toContain('src="app.js"');
  });

  it("leaves remote and unknown assets untouched", () => {
    const html = '<link href="https://cdn.x/a.css" rel="stylesheet"><script src="//cdn.x/b.js"></script><script src="nope.js"></script>';
    expect(inlineAssets(html, files)).toBe(html);
  });
});

describe("parseCsv", () => {
  it("parses quoted cells, escaped quotes and CRLF", () => {
    expect(parseCsv('name,quote\r\n"Doe, J","said ""hi"""\r\nx,y', ",")).toEqual([
      ["name", "quote"], ["Doe, J", 'said "hi"'], ["x", "y"],
    ]);
  });

  it("supports tab delimiters and a trailing newline", () => {
    expect(parseCsv("a\tb\n1\t2\n", "\t")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("returns no rows for empty input", () => {
    expect(parseCsv("", ",")).toEqual([]);
  });
});

it("resolves nested page assets without mixing unrelated directories", () => {
  const files = [file("admin/style.css", "admin"), file("shop/style.css", "shop"), file("app.js", "root")];
  const html = '<link href="./style.css?v=1"><script src="../app.js"></script>';
  const rendered = inlineAssets(html, files, "shop/index.html");
  expect(rendered).toContain("shop");
  expect(rendered).toContain("root");
  expect(rendered).not.toContain("admin");
  expect(resolve(files, "style.css")).toBeUndefined();
  expect(resolve(files, "../../app.js", "shop/index.html")).toBeUndefined();
});

it("stops parsing a CSV preview at the requested number of complete rows", () => {
  expect(parseCsv('a,b\n1,"two\nlines"\n2,rest', ",", 2)).toEqual([["a", "b"], ["1", "two\nlines"]]);
});
