// A version of the interest profile or the findings note beside the version before it, line by line, for the history.

import { diffArrays } from "diff";

/**
 * One line of the two versions: kept, added, or removed; or changed, an added line in place of a removed one, which
 * shows as the replaced line followed by the changed line.
 */
export interface ComparedLine {
  text: string;
  change: "kept" | "added" | "changed" | "replaced" | "removed";
}

/** The lines of both versions in order, blank lines left out. */
export function compareVersions(previousText: string, text: string): ComparedLine[] {
  const lines: ComparedLine[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  // In a run of removed and added lines, the first added lines take the place of the first removed ones.
  const addRun = () => {
    const changed = Math.min(removed.length, added.length);
    lines.push(
      ...removed.map((line, index): ComparedLine => ({ text: line, change: index < changed ? "replaced" : "removed" })),
      ...added.map((line, index): ComparedLine => ({ text: line, change: index < changed ? "changed" : "added" })),
    );
    removed = [];
    added = [];
  };
  for (const part of diffArrays(splitLines(previousText), splitLines(text))) {
    if (part.removed) removed.push(...part.value);
    else if (part.added) added.push(...part.value);
    else {
      addRun();
      lines.push(...part.value.map((line): ComparedLine => ({ text: line, change: "kept" })));
    }
  }
  addRun();
  return lines;
}

/** What changed in one line of text, such as "+2 lines, 1 changed". */
export function summarizeComparison(lines: readonly ComparedLine[]): string {
  const count = (change: ComparedLine["change"]) => lines.filter((line) => line.change === change).length;
  const [added, changed, removed] = [count("added"), count("changed"), count("removed")];
  const parts = [
    added > 0 ? `+${added} ${added === 1 ? "line" : "lines"}` : undefined,
    changed > 0 ? `${changed} changed` : undefined,
    removed > 0 ? `−${removed} ${removed === 1 ? "line" : "lines"}` : undefined,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? "No line changed" : parts.join(", ");
}

function splitLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}
