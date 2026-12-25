// The giant word: one line of letters fitted to the full width through the
// typeface's width axis, so "Plan" and "Research + Strategy" both fill it.
export const NARROW = 62;
export const WIDE = 125;
const SPACE = 0.2; // em between words

let ruler: HTMLElement | null = null;
const known = new Map<string, number>();

/** Width of `text` in em at one end of the width axis. */
function widthOf(text: string, axis: number): number {
  const key = `${axis}${text}`;
  const cached = known.get(key);
  if (cached !== undefined) return cached;
  ruler ??= Object.assign(document.createElement("div"), { className: "word-ruler", ariaHidden: "true" });
  ruler.replaceChildren(
    ...Array.from(text, (letter) => {
      const span = document.createElement("span");
      span.textContent = letter === " " ? "" : letter;
      span.style.cssText = `display:inline-block;${letter === " " ? `width:${SPACE}em` : ""}`;
      return span;
    })
  );
  ruler.style.fontVariationSettings = `"wdth" ${axis}, "wght" 820`;
  document.body.append(ruler);
  const width = ruler.getBoundingClientRect().width / 100;
  ruler.remove();
  // Measured with the stand-in font, the width would be wrong for good.
  if (document.fonts.status === "loaded") known.set(key, width);
  return width;
}

/** Sets size, width axis and spacing so `text` fills `room` without passing `tallest`. */
export function fitWord(el: HTMLElement, text: string, room: number, tallest: number, base = NARROW): void {
  const narrow = widthOf(text, base);
  const wide = widthOf(text, WIDE);
  if (!narrow || wide <= narrow) return;
  const size = Math.min(tallest, room / narrow);
  const axis = Math.min(WIDE, base + ((room / size - narrow) / (wide - narrow)) * (WIDE - base));
  const left = room / size - (narrow + ((wide - narrow) * (axis - base)) / (WIDE - base));
  el.style.fontSize = `${size}px`;
  el.style.setProperty("--fit", axis.toFixed(2));
  el.style.setProperty("--ls", `${Math.min(0.06, Math.max(0, left / text.length)).toFixed(4)}em`);
}

/** Letters as separate boxes: the outer one clips, the inner one moves. */
export function letterElements(text: string): HTMLElement[] {
  return Array.from(text, (letter) => {
    const box = document.createElement("span");
    box.className = letter === " " ? "l sp" : "l";
    if (letter !== " ") box.append(Object.assign(document.createElement("b"), { textContent: letter }));
    return box;
  });
}
