/** Opens the command palette (components/AppShell.tsx) from anywhere. */
export const PALETTE_EVENT = "agentsphere:palette";

export const openPalette = (): void => {
  window.dispatchEvent(new Event(PALETTE_EVENT));
};
