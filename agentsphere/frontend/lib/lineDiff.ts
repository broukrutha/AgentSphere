import { diffLines } from "diff";

type Line =
  | { kind: "gap"; count: number }
  | {
      kind: "added" | "removed" | "context";
      saved?: number;
      current?: number;
      text: string;
      ending?: string;
    };

const CONTEXT = 3;

/** Read from the saved version towards the current one. Bound both the edit
 * search and the rendered list. Full sources are always available on fallback. */
export function lineChanges(saved: string, current: string) {
  if (saved.length + current.length > 400_000) return;
  if (saved.split("\n", 10_001).length > 10_000 || current.split("\n", 10_001).length > 10_000) return;
  const chunks = diffLines(saved, current, { maxEditLength: 800, timeout: 60 });
  if (!chunks) return;

  const rows: Line[] = [];
  let added = 0, removed = 0;
  let before = 1, after = 1;
  const differentEnd = saved.endsWith("\n") !== current.endsWith("\n");
  for (const [index, chunk] of chunks.entries()) {
    const kind = chunk.added ? "added" : chunk.removed ? "removed" : "context";
    const terminated = chunk.value.endsWith("\n");
    const lines = (terminated ? chunk.value.slice(0, -1) : chunk.value).split("\n");
    if (chunk.added) added += lines.length;
    if (chunk.removed) removed += lines.length;
    const head = index === 0 ? 0 : CONTEXT;
    const tail = index === chunks.length - 1 ? 0 : CONTEXT;
    const hidden = lines.length - head - tail;
    for (let i = 0; i < lines.length; i++) {
      if (rows.length >= 1_200) return;
      if (kind === "context" && hidden > 1 && i === head) {
        rows.push({ kind: "gap", count: hidden });
        before += hidden;
        after += hidden;
        i += hidden - 1;
        continue;
      }
      const hasBreak = terminated || i < lines.length - 1;
      const crlf = hasBreak && lines[i].endsWith("\r");
      rows.push({
        kind,
        saved: chunk.added ? undefined : before++,
        current: chunk.removed ? undefined : after++,
        text: crlf ? lines[i].slice(0, -1) : lines[i],
        ending: crlf && kind !== "context" ? "CRLF"
          : !hasBreak && differentEnd ? "No final newline" : undefined,
      });
    }
  }
  return { added, removed, rows };
}
