import { maskWorksheetSql } from "./worksheetStatement";

interface ParenthesisGroup {
  start: number;
  end?: number;
  parent?: ParenthesisGroup;
}

export function sqlParenthesisMarks(group: ParenthesisGroup | undefined) {
  if (!group) return [];
  const { start, end } = group;
  if (end === undefined) return [{ from: start, to: start + 1, kind: "unmatched" }] as const;
  return [
    { from: start, to: start + 1, kind: "open" },
    { from: start + 1, to: end, kind: "inside" },
    { from: end, to: end + 1, kind: "close" },
  ] as const;
}

function countBefore(offsets: number[], target: number) {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function sqlTextOffsets(source: string) {
  const lineStarts = [0];
  const crSource: number[] = [];
  const crCaret: number[] = [];
  for (const { index, 0: newline } of source.matchAll(/\r\n?|\n/g)) {
    lineStarts.push(index + newline.length);
    // Textarea selections count a CRLF as one character. The overlay uses the original offsets.
    if (newline === "\r\n") {
      crCaret.push(index - crSource.length);
      crSource.push(index);
    }
  }
  const toSourceOffset = (caret: number) => caret + countBefore(crCaret, caret);
  const toCaretOffset = (offset: number) => offset - countBefore(crSource, offset);
  const lineAt = (offset: number) => countBefore(lineStarts, offset + 1);
  return { lineStarts, lineAt, toSourceOffset, toCaretOffset };
}

export function indexSqlReading(source: string, worksheet: boolean) {
  const positions = sqlTextOffsets(source);
  const offsets: number[] = [];
  const groups: ParenthesisGroup[] = [];
  let parent: ParenthesisGroup | undefined;
  for (const { index, 0: char } of maskWorksheetSql(source, true, worksheet).matchAll(/[()]/g)) {
    offsets.push(index);
    if (char === "(") {
      parent = { start: index, parent };
      groups.push(parent);
    } else if (parent) {
      parent.end = index;
      groups.push(parent);
      parent = parent.parent;
    } else {
      groups.push({ start: index });
    }
  }

  const groupAt = (offset: number) => {
    const next = countBefore(offsets, offset);
    if (offsets[next] === offset) return { group: groups[next], boundary: offset };
    const previous = offsets[next - 1];
    const group = groups[next - 1];
    if (!group) return undefined;
    if (previous === offset - 1) return { group, boundary: previous };
    const containing = source[previous] === "(" ? group : group.parent;
    return containing ? { group: containing, boundary: undefined } : undefined;
  };

  return { ...positions, groupAt };
}
