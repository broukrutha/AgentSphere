import { expect, it } from "vitest";
import { compareFiles } from "@/lib/resultHistory";

const file = (path: string, content = "") => ({ path, content, language: "text" });

it("compares saved and current results by full path, including empty files", () => {
  const before = [file("api/setup.py"), file("ui/setup.py", "1"), file("old.md")];
  const after = [file("api/setup.py"), file("ui/setup.py", "2"), file("new.md")];
  const rows = compareFiles(before, after);
  expect(rows.map((row) => row.status)).toEqual(["Unchanged", "Changed", "Saved only", "Current only"]);
  expect(rows[1]).toMatchObject({ file: { content: "1" }, latest: { content: "2" } });
});

it("does not claim that files disappeared while the active run is unfinished", () => {
  expect(compareFiles([file("notes.md")], null)[0].status).toBe("");
});
