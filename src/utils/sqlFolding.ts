import { countColumn } from "@codemirror/state";
import { maskWorksheetSql } from "./worksheetStatement";

export interface SqlFoldRange {
  start: number;
  end: number;
  firstLine: number;
  lastLine: number;
  label: string;
}

const BLOCKS = {
  BEGIN: "BEGIN/END block",
  IF: "IF block",
  LOOP: "LOOP block",
  CASE: "CASE block",
} as const;
type Block = keyof typeof BLOCKS;
type Boundary = { offset: number; line: number };

export function sqlFoldRanges(source: string, worksheet: boolean) {
  const code = maskWorksheetSql(source, true, worksheet);
  const lines = code.split("\n");
  const ranges = new Map<number, SqlFoldRange>();
  const blocks: (Boundary & { kind: Block })[] = [];
  const parentheses: (Boundary & { query: boolean })[] = [];
  const add = (open: Boundary, close: Boundary, label: string) => {
    if (open.line >= close.line) return;
    if (open.line + 1 === close.line) {
      const newline = source.indexOf("\n", open.offset);
      if (open.offset >= newline - Number(source[newline - 1] === "\r")) return;
    }
    const existing = ranges.get(open.line);
    if (existing && existing.start < open.offset) return;
    ranges.set(open.line, { start: open.offset, end: close.offset, firstLine: open.line, lastLine: close.line, label });
  };

  const query = /\s*(?:SELECT|WITH)(?![\w$#])/iy;
  const suffix = /\s+(IF|LOOP|CASE)(?![\w$#])/iy;
  let start = 0;
  let plsqlDepth = 0;
  let endSuffix = "";
  for (const [lineNumber, text] of lines.entries()) {
    if (text.trim() === "/") {
      blocks.length = 0;
      parentheses.length = 0;
      plsqlDepth = 0;
      endSuffix = "";
    }
    for (const match of text.matchAll(/[A-Za-z_][\w$#]*|[().;]/g)) {
      const token = match[0].toUpperCase();
      const offset = start + match.index;
      const here = { offset, line: lineNumber };
      if (token === endSuffix) {
        endSuffix = "";
        continue;
      }
      endSuffix = "";
      if (token === "(") {
        query.lastIndex = offset + 1;
        parentheses.push({ offset: offset + 1, line: lineNumber, query: query.test(code) });
      } else if (token === ")") {
        const open = parentheses.pop();
        if (open?.query) add(open, here, "subquery");
      } else if (token === "END") {
        suffix.lastIndex = offset + match[0].length;
        endSuffix = suffix.exec(code)?.[1].toUpperCase() ?? "";
        const open = blocks.at(-1);
        if (open && (endSuffix ? open.kind === endSuffix : open.kind === "BEGIN" || open.kind === "CASE")) {
          blocks.pop();
          if (open.kind === "BEGIN") plsqlDepth--;
          add(open, here, BLOCKS[open.kind]);
        }
      } else if (token === "BEGIN" || token === "CASE" || (plsqlDepth > 0 && (token === "IF" || token === "LOOP"))) {
        blocks.push({ offset: offset + match[0].length, line: lineNumber, kind: token });
        if (token === "BEGIN") plsqlDepth++;
      }
    }
    start += text.length + 1;
  }
  return ranges;
}

export function sqlSourceLines(source: string, tabSize: number) {
  let offset = 0;
  let indent = 0;
  return source.split("\n").map(text => {
    const start = offset;
    offset += text.length + 1;
    const content = text.replace(/\r$/, "");
    // Continue the guides through blank lines so spacing inside a block stays readable.
    if (content.trim()) indent = countColumn(content.match(/^[ \t]*/)?.[0] ?? "", tabSize);
    return { start, end: start + content.length, indent };
  });
}
