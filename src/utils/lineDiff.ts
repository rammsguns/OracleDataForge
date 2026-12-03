/** Line diff used by Version History and schema comparison. */
export type DiffLine = { kind: "same" | "add" | "del"; text: string };

type LineMatch = { oldIndex: number; newIndex: number };
const MAX_LCS_CELLS = 500_000;

function uniqueLineIndexes(lines: string[], start: number, end: number) {
  const indexes = new Map<string, number>();
  for (let i = start; i < end; i++) {
    indexes.set(lines[i], indexes.has(lines[i]) ? -1 : i);
  }
  return indexes;
}

/** Find the longest ordered sequence of lines that are unique on both sides. */
function findAnchors(oldLines: string[], newLines: string[], oldStart: number, oldEnd: number, newStart: number, newEnd: number) {
  const oldIndexes = uniqueLineIndexes(oldLines, oldStart, oldEnd);
  const newIndexes = uniqueLineIndexes(newLines, newStart, newEnd);
  const matches: LineMatch[] = [];
  const predecessors: number[] = [];
  const tails: number[] = [];
  for (const [line, oldIndex] of oldIndexes) {
    const newIndex = newIndexes.get(line);
    if (oldIndex < 0 || newIndex === undefined || newIndex < 0 || !line.trim()) continue;

    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (matches[tails[mid]].newIndex < newIndex) low = mid + 1;
      else high = mid;
    }
    predecessors.push(low === 0 ? -1 : tails[low - 1]);
    tails[low] = matches.length;
    matches.push({ oldIndex, newIndex });
  }

  const anchors: LineMatch[] = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = predecessors[i]) anchors.push(matches[i]);
  return anchors.reverse();
}

export function diffLines(oldSrc: string, newSrc: string): { lines: DiffLine[]; groupedChanges: boolean } {
  return diffLineArrays(oldSrc.split("\n"), newSrc.split("\n"));
}

export function diffLineArrays(oldLines: string[], newLines: string[]): { lines: DiffLine[]; groupedChanges: boolean } {
  const lines: DiffLine[] = [];
  let groupedChanges = false;

  function append(kind: DiffLine["kind"], source: string[], start: number, end: number) {
    for (let i = start; i < end; i++) lines.push({ kind, text: source[i] });
  }

  function diffRange(oldStart: number, oldEnd: number, newStart: number, newEnd: number, allowAnchors: boolean) {
    while (oldStart < oldEnd && newStart < newEnd && oldLines[oldStart] === newLines[newStart]) {
      lines.push({ kind: "same", text: oldLines[oldStart++] });
      newStart++;
    }
    const suffixEnd = oldEnd;
    while (oldStart < oldEnd && newStart < newEnd && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }

    const oldCount = oldEnd - oldStart;
    const newCount = newEnd - newStart;
    if (oldCount === 0 || newCount === 0) {
      append("del", oldLines, oldStart, oldEnd);
      append("add", newLines, newStart, newEnd);
    } else if ((oldCount + 1) * (newCount + 1) <= MAX_LCS_CELLS) {
      const width = newCount + 1;
      const lcs = new Uint32Array((oldCount + 1) * width);
      for (let i = oldCount - 1; i >= 0; i--) {
        for (let j = newCount - 1; j >= 0; j--) {
          const cell = i * width + j;
          lcs[cell] = oldLines[oldStart + i] === newLines[newStart + j]
            ? 1 + lcs[cell + width + 1]
            : Math.max(lcs[cell + width], lcs[cell + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < oldCount && j < newCount) {
        const cell = i * width + j;
        if (oldLines[oldStart + i] === newLines[newStart + j]) {
          lines.push({ kind: "same", text: oldLines[oldStart + i++] });
          j++;
        } else if (lcs[cell + width] >= lcs[cell + 1]) {
          lines.push({ kind: "del", text: oldLines[oldStart + i++] });
        } else {
          lines.push({ kind: "add", text: newLines[newStart + j++] });
        }
      }
      append("del", oldLines, oldStart + i, oldEnd);
      append("add", newLines, newStart + j, newEnd);
    } else {
      const anchors = allowAnchors ? findAnchors(oldLines, newLines, oldStart, oldEnd, newStart, newEnd) : [];
      if (anchors.length === 0) {
        groupedChanges = true;
        append("del", oldLines, oldStart, oldEnd);
        append("add", newLines, newStart, newEnd);
      } else {
        for (const { oldIndex, newIndex } of anchors) {
          diffRange(oldStart, oldIndex, newStart, newIndex, false);
          lines.push({ kind: "same", text: oldLines[oldIndex] });
          oldStart = oldIndex + 1;
          newStart = newIndex + 1;
        }
        diffRange(oldStart, oldEnd, newStart, newEnd, false);
      }
    }
    append("same", oldLines, oldEnd, suffixEnd);
  }

  diffRange(0, oldLines.length, 0, newLines.length, true);
  return { lines, groupedChanges };
}
