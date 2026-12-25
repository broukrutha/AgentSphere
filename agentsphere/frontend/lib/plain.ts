// The run panel shows a few lines of what an agent is writing. Rendering
// markdown for that would jump about, so its marks are taken out instead.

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
    .replace(/^\s*\|?[\s:|-]{5,}\|?\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n");

const inFence = (text: string): boolean => (text.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;

/** The newest part of a text that is still being written. */
export function tailOf(text: string, length = 900): Excerpt {
  const cut = text.length > length ? text.slice(text.indexOf("\n", text.length - length) + 1 || -length) : text;
  const code = inFence(text);
  return { text: (code ? cut.replace(/^\s*```.*$/gm, "") : unmark(cut)).trim(), code };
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
