// Matching for the command palette, kept pure so it can be tested.

export interface Command {
  id: string;
  title: string;
  hint?: string;
  group: string;
  /** Extra words that should find it, e.g. "dark light" for the theme. */
  keywords?: string;
}

/** Higher is better; 0 means no match. Every typed word has to match. */
function score(command: Command, words: string[]): number {
  const title = command.title.toLowerCase();
  const rest = `${command.keywords ?? ""} ${command.hint ?? ""} ${command.group}`.toLowerCase();
  let total = 0;
  for (const word of words) {
    if (title.startsWith(word)) total += 4;
    else if (title.includes(` ${word}`)) total += 3;
    else if (title.includes(word)) total += 2;
    else if (rest.includes(word)) total += 1;
    else return 0;
  }
  return total;
}

/** Best matches first within each group; groups keep their original order. */
export function filterCommands<C extends Command>(commands: C[], query: string): C[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return commands;
  const groups = Array.from(new Set(commands.map((c) => c.group)));
  return commands
    .map((command, index) => ({ command, index, score: score(command, words) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        groups.indexOf(a.command.group) - groups.indexOf(b.command.group) ||
        b.score - a.score ||
        a.index - b.index
    )
    .map((entry) => entry.command);
}
