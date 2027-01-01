// The run panel shows a few lines of what an agent is writing. Rendering
// markdown for that would jump about, so its marks are taken out instead.

/** Show the full objective when the orchestrator supplied its default task. */
export function taskText(agent: string, task?: string): string {
  if (!task) return "";
  const prefix = `Complete the ${agent} specialist responsibility for this objective. Return only that specialist's deliverable.\n\nObjective:\n`;
  return task.startsWith(prefix) ? task.slice(prefix.length) : task;
}

export interface Excerpt {
  text: string;
  code: boolean;
}

const unmark = (text: string): string =>
  text
    .replace(/^\s*```.*$/gm, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^(\s*)[*+-]\s+/gm, "$1• ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[ \t]*\|?[ \t:|-]{5,}\|?[ \t]*$\n?/gm, "")
    // A table row reads as its cells.
    .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, cells: string) => cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" · "))
    .replace(/\n{3,}/g, "\n\n");

/**
 * A text that is still being written, without the table that has only just
 * begun: until its second line is there, a table is a row of loose bars.
 */
export function withoutHalfTable(text: string): string {
  if (inFence(text)) return text;
  // A line break at the end does not end the table; an empty line does.
  const lines = text.replace(/\n$/, "").split("\n");
  let from = lines.length;
  while (from > 0 && lines[from - 1].trimStart().startsWith("|")) from--;
  const table = lines.slice(from);
  if (table.length === 0) return text;
  const bars = (row = "") => row.split("|").length;
  const whole = (row: string | undefined) => bars(row) >= bars(table[0]) && row!.trimEnd().endsWith("|");
  if (!whole(table[1])) return lines.slice(0, from).join("\n");
  return whole(table[table.length - 1]) ? text : lines.slice(0, -1).join("\n");
}

const inFence = (text: string): boolean => (text.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;

/** The newest part of a text that is still being written. */
export function tailOf(text: string, length = 900): Excerpt {
  const cut = text.length > length ? text.slice(text.indexOf("\n", text.length - length) + 1 || -length) : text;
  const code = inFence(text);
  return { text: (code ? cut.replace(/^\s*```.*$/gm, "") : unmark(withoutHalfTable(cut))).trim(), code };
}

/** The opening of a finished text, for watching it again. */
export function openingOf(text: string, length = 620): Excerpt {
  const start = text.trimStart();
  // An answer that is mostly one code block opens with that code.
  const fence = start.match(/```[^\n]*\n([\s\S]*?)(?:\n\s*```|$)/);
  const code = Boolean(fence && (fence.index! < 160 || fence[1].length > start.length * 0.5));
  const whole = code ? fence![1] : /^<(!doctype|html|svg)/i.test(start) ? start : unmark(start).trim();
  const isCode = code || whole === start && start.startsWith("<");
  const cut = whole.length > length ? whole.slice(0, whole.lastIndexOf(isCode ? "\n" : " ", length)) : whole;
  return { text: cut, code: isCode };
}
