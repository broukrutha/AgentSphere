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
    expect(kindOf(file("output", "", "svg"))).toBe("svg");
    expect(kindOf(file("output", "", "markdown"))).toBe("markdown");
    expect(kindOf(file("page", "  <!DOCTYPE html><html></html>"))).toBe("html");
    expect(kindOf(file("icon", '  <svg viewBox="0 0 10 10"></svg>'))).toBe("svg");
    expect(kindOf(file("icon", '<?xml version="1.0"?><svg></svg>'))).toBe("svg");
  });

  it("ext handles dotless filenames and directories containing dots", () => {
    expect(ext("a/b.Tar.GZ")).toBe("gz");
    expect(ext("json")).toBe("");
    expect(ext("dir.d/html")).toBe("");
    expect(ext("dir/file.")).toBe("");
  });
});

describe("resolve", () => {
  const files = [file("site/css/style.css"), file("other/css/style.css"), file("app.js"), file("nested/app.js")];

  it("finds a sibling by relative path, suffix or basename with exact > suffix > basename precedence", () => {
    expect(resolve(files, "./css/style.css?v=2", "site/pages/index.html")?.path).toBe("site/css/style.css");
    expect(resolve(files, "../css/style.css", "site/pages/index.html")?.path).toBe("site/css/style.css");
    expect(resolve(files, "../css/style.css", "other/pages/index.html")?.path).toBe("other/css/style.css");
    expect(resolve(files, "/app.js#x")?.path).toBe("app.js");
    expect(resolve(files, "missing.js")).toBeUndefined();
  });

  it("prefers suffix match over basename match", () => {
    const candidates = [file("a/index.css"), file("b/c/index.css")];
    expect(resolve(candidates, "./c/index.css")?.path).toBe("b/c/index.css");
  });
});

describe("inlineAssets", () => {
  const files = [
    file("style.css", "body{color:red} </style\n><script>alert(1)</script>"),
    file("app.js", "if (a) { b('</script>'); c('</script\n>'); }"),
  ];

  it("inlines local CSS and JS, escapes closing tags, preserves safe script attrs, and injects CSP meta", () => {
    const html =
      '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head>' +
      '<body><script type="module" defer src="app.js"></script></body></html>';
    const out = inlineAssets(html, files);
    expect(out).toContain('<head>\n<meta http-equiv="Content-Security-Policy"');
    expect(out).toContain("default-src 'none'");
    expect(out).toContain("<style>\nbody{color:red} <\\/style\n><script>alert(1)</script>\n</style>");
    expect(out).toContain('<script type="module" defer>\nif (a) { b(\'<\\/script>\'); c(\'<\\/script\n>\'); }\n</script>');
    expect(out).not.toContain('src="app.js"');
  });

  it("injects CSP at start when no <head> exists, skips comments, and requires rel=stylesheet", () => {
    const html =
      '<!-- <link rel="stylesheet" href="style.css"> -->' +
      '<link rel="preload" as="style" href="style.css">' +
      '<link rel="stylesheet" href="style.css">';
    const out = inlineAssets(html, files);
    expect(out.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(out).toContain('<!-- <link rel="stylesheet" href="style.css"> -->');
    expect(out).toContain('<link rel="preload" as="style" href="style.css">');
    expect(out).toContain("<style>\nbody{color:red}");
  });

  it("leaves remote and unknown assets untouched while injecting CSP", () => {
    const html = '<link href="https://cdn.x/a.css" rel="stylesheet"><script src="//cdn.x/b.js"></script><script src="nope.js"></script>';
    const out = inlineAssets(html, files);
    expect(out).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(out).toContain(html);
  });
});

describe("parseCsv", () => {
  it("parses quoted cells, escaped quotes and CRLF", () => {
    expect(parseCsv('name,quote\r\n"Doe, J","said ""hi"""\r\nx,y', ",")).toEqual([
      ["name", "quote"], ["Doe, J", 'said "hi"'], ["x", "y"],
    ]);
  });

  it("does not enter quote mode for an unquoted quote mid-cell", () => {
    expect(parseCsv('foo"bar,baz\n1,2', ",")).toEqual([
      ['foo"bar', "baz"],
      ["1", "2"],
    ]);
  });

  it("supports tab delimiters and a trailing newline", () => {
    expect(parseCsv("a\tb\n1\t2\n", "\t")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("returns no rows for empty input", () => {
    expect(parseCsv("", ",")).toEqual([]);
  });
});
