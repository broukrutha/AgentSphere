// The files of a workspace: what the user added and what the agents wrote.
import type { WorkspaceEntry } from "@/lib/types";
import type { ArtifactFile } from "@/lib/inferFilename";

// Extensions we know are safe to read as text. Anything else (and not a
// text/* or +json/+xml type) is listed but not read: file.text() on a large
// binary can hang the tab.
const TEXT_EXTENSIONS = [
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss", ".less",
  ".yml", ".yaml", ".xml", ".toml", ".ini", ".env",
  ".sh", ".bash", ".sql", ".log",
];

// File contents travel with every prompt, so their combined size is capped:
// past this the models' context windows overflow.
export const MAX_FILE_CONTEXT_CHARS = 300_000;

export function isTextFile(file: { name: string; type: string }): boolean {
  const type = file.type.toLowerCase();
  if (type.startsWith("text/")) return true;
  if (type === "application/json" || type.endsWith("+json")) return true;
  if (type === "application/xml" || type.endsWith("+xml")) return true;
  const name = file.name.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => name.endsWith(ext));
}

const newId = () => `file_${crypto.randomUUID()}`;

export function readFiles(files: File[]): Promise<WorkspaceEntry[]> {
  return Promise.all(
    files.map(async (file) => ({
      id: newId(),
      name: file.name,
      path: file.webkitRelativePath || file.name,
      kind: "file" as const,
      size: file.size,
      content: isTextFile(file) ? await file.text() : undefined,
    }))
  );
}

/** Adding a file again replaces the earlier copy instead of listing it twice. */
export function addEntries(current: WorkspaceEntry[], added: WorkspaceEntry[]): WorkspaceEntry[] {
  const byPath = new Map(current.map((entry) => [entry.path, entry]));
  for (const entry of added) byPath.set(entry.path, entry);
  return Array.from(byPath.values());
}

/** Files a run wrote. One with the name of an existing file is its new version. */
export function addGenerated(current: WorkspaceEntry[], generated: ArtifactFile[]): WorkspaceEntry[] {
  const byPath = new Map(current.map((entry) => [entry.path, entry]));
  for (const file of generated) {
    const name = file.path.split("/").pop() || file.path;
    const existing = byPath.get(file.path) ?? current.find((entry) => entry.name === name);
    if (existing && existing.path !== file.path) byPath.delete(existing.path);
    byPath.set(file.path, {
      id: existing?.id ?? newId(),
      name,
      path: file.path,
      kind: "file",
      size: new Blob([file.content]).size,
      content: file.content,
    });
  }
  return Array.from(byPath.values());
}

/** The text sent to the agents along with a prompt. */
export function fileContextOf(entries: WorkspaceEntry[]): string {
  const context = entries
    .filter((entry) => entry.content)
    .map((entry) => `--- ${entry.path || entry.name} ---\n${entry.content}`)
    .join("\n\n");
  if (context.length <= MAX_FILE_CONTEXT_CHARS) return context;
  return (
    context.slice(0, MAX_FILE_CONTEXT_CHARS) +
    "\n\n[...file context truncated: uploaded files exceeded the size limit for this request...]"
  );
}
