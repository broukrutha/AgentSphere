/** The layouts of app/stage.css: side by side, stacked, or a phone held sideways. */
export type ScreenShape = "wide" | "tall" | "flat";

/** Keep in step with the media queries in app/stage.css. */
export function screenShape(width: number, height: number): ScreenShape {
  if (width >= 560 && height <= 480) return "flat";
  return width <= 760 ? "tall" : "wide";
}

/** The most a giant word may take of the screen's height. */
export const WORD_SHARE: Record<ScreenShape, number> = { wide: 0.44, tall: 0.2, flat: 0.24 };
