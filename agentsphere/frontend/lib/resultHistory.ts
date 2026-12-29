import type { ArtifactFile } from "./inferFilename";

export interface ResultSummary {
  id: string;
  prompt: string;
  created_at: string;
  tokens: number;
  mode: string | null;
}

export interface ResultPage {
  items: ResultSummary[];
  next: string | null;
}

export interface SavedResult {
  id: string;
  prompt: string;
  artifact: string;
}

/** Compare full paths. An empty file and a missing file are different. */
export function compareFiles(saved: ArtifactFile[], current: ArtifactFile[] | null) {
  const before = new Map(saved.map((file) => [file.path, file]));
  const after = new Map(current?.map((file) => [file.path, file]));
  return Array.from(new Set([...before.keys(), ...after.keys()]), (path) => {
    const file = before.get(path);
    const latest = after.get(path);
    const status = !current ? "" : !file ? "Current only" : !latest ? "Saved only"
      : file.content === latest.content ? "Unchanged" : "Changed";
    return { path, file, latest, status };
  });
}
