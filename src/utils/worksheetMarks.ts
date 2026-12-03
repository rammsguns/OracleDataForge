export const MARK_COLORS = {
  Yellow: "#e9ae28",
  Green: "#48ba77",
  Blue: "#509fee",
  Pink: "#ed75a8",
  Purple: "#a589f3",
} as const;

export type MarkColor = keyof typeof MARK_COLORS;
export type WorksheetMark = { text: string; mode: "text" | "word"; color: MarkColor };
export type WorksheetFindState = { query: string; color: MarkColor; marks: WorksheetMark[] };
export const EMPTY_WORKSHEET_FIND: WorksheetFindState = { query: "", color: "Yellow", marks: [] };
type Match = { start: number; end: number };
type Decoration = Match & { color?: MarkColor; find?: "match" | "active" };

const wordPattern = /[\p{L}\p{M}\p{N}_$#]+/gu;

export function selectedWorksheetWord(value: string, start: number, end: number) {
  if (start === end) return undefined;
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = value.indexOf("\n", start);
  for (const word of value.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).matchAll(wordPattern)) {
    const from = lineStart + word.index;
    if (from > start) break;
    if (end <= from + word[0].length) return word[0];
  }
}

export function worksheetMatches(value: string, text: string, mode: WorksheetMark["mode"] = "text"): Match[] {
  if (!text) return [];
  const literal = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (mode === "word") {
    const contains = new RegExp(literal, "iu");
    const matches: Match[] = [];
    for (const word of value.matchAll(wordPattern)) {
      if (contains.test(word[0])) matches.push({ start: word.index, end: word.index + word[0].length });
    }
    return matches;
  }
  return Array.from(value.matchAll(new RegExp(literal, "giu")), match => ({
    start: match.index, end: match.index + match[0].length,
  }));
}

export const WORKSHEET_PAINT_BUDGET = 4000;

type Viewport = { top: number; left: number; width: number; height: number; cellWidth: number };

function measuredColumns(line: string, left: number, right: number, cellWidth: number, measureText: (text: string) => number) {
  const tabWidth = 2 * cellWidth;
  const widthAt = (offset: number) => {
    let width = 0;
    const chunks = line.slice(0, offset).split("\t");
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) width = (Math.floor(width / tabWidth) + 1) * tabWidth;
      width += measureText(chunks[i]);
    }
    return width;
  };
  const offsetAt = (target: number) => {
    let start = 0;
    let end = line.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (widthAt(mid) < target) start = mid + 1;
      else end = mid;
    }
    return start;
  };
  const lineWidth = widthAt(line.length);
  if (lineWidth < left * cellWidth) return null;
  let start = offsetAt(left * cellWidth);
  let end = lineWidth < right * cellWidth ? line.length + 1 : offsetAt(right * cellWidth);
  // Binary search uses UTF-16 offsets. Keep both halves of a surrogate pair together.
  if (/[\uDC00-\uDFFF]/.test(line[start] ?? "")) start--;
  if (/[\uDC00-\uDFFF]/.test(line[end] ?? "")) end++;
  return { start, end };
}

export function worksheetViewportRanges(
  lines: string[], offsets: number[], lineHeight: number, viewport: Viewport, measureText?: (text: string) => number,
): Match[] {
  const first = Math.min(lines.length - 1, Math.max(0, Math.floor((viewport.top - 10) / lineHeight) - 1));
  const last = Math.min(lines.length - 1, first + Math.ceil((viewport.height || 240) / lineHeight) + 2);
  const left = Math.max(0, Math.floor((viewport.left - 12) / viewport.cellWidth) - 24);
  const right = Math.ceil((viewport.left + (viewport.width || 960)) / viewport.cellWidth) + 24;

  const ranges: Match[] = [];
  for (let row = first; row <= last; row++) {
    const line = lines[row];
    const offset = offsets[row];
    // Count tab stops in columns to keep matches visible on horizontally scrolled lines.
    let start = left;
    let end = right;
    if (measureText && /[^\x00-\x7f]/.test(line)) {
      const measured = measuredColumns(line, left, right, viewport.cellWidth, measureText);
      if (!measured) continue;
      ({ start, end } = measured);
    } else if (line.includes("\t")) {
      let column = 0;
      let index = 0;
      for (; index < line.length && column < left; index++) {
        column += line[index] === "\t" ? 2 - column % 2 : 1;
      }
      start = column > left ? index - 1 : index;
      if (column < left) continue;
      for (; index < line.length && column < right; index++) {
        column += line[index] === "\t" ? 2 - column % 2 : 1;
      }
      end = column < right ? line.length + 1 : index;
    }
    // Include the newline at the right edge when it is visible so a multiline match can cross it.
    end = Math.min(end, line.length + (row < lines.length - 1 ? 1 : 0));
    if (end > start) ranges.push({ start: offset + start, end: offset + end });
  }
  return ranges;
}

export function worksheetDecorations(
  marks: { color: MarkColor; matches: Match[] }[],
  search: Match[],
  active: number,
  from: number,
  to: number,
  viewportRanges: Match[],
): Decoration[] {
  if (from >= to) return [];
  const layersToPaint = [...marks, { matches: search, color: undefined }];
  const searchLayer = marks.length;
  const activeLayer = searchLayer + 1;
  const boundary = (matches: Match[], key: "start" | "end", offset: number) => {
    let first = 0;
    let last = matches.length;
    while (first < last) {
      const mid = (first + last) >>> 1;
      if (matches[mid][key] < offset) first = mid + 1;
      else last = mid;
    }
    return first;
  };
  const slices = (start: number, end: number) => layersToPaint.map(({ matches }) => ({
    first: boundary(matches, "end", start + 1),
    last: boundary(matches, "start", end),
  }));
  type Event = { offset: number; layer: number; color?: MarkColor; open: boolean };
  const events: Event[] = [];
  const add = (start: number, end: number, layer: number, color?: MarkColor) => {
    events.push({ offset: start, layer, color, open: true });
    events.push({ offset: end, layer, open: false });
  };
  const addPaintRange = (start: number, end: number, ranges: ReturnType<typeof slices>) => {
    layersToPaint.forEach(({ matches, color }, layer) => {
      const { first, last } = ranges[layer];
      for (let i = first; i < last; i++) {
        if (layer === searchLayer && i === active) continue;
        const hit = matches[i];
        add(Math.max(hit.start, start), Math.min(hit.end, end), layer, color);
      }
    });
  };
  const fullRanges = slices(from, to);
  if (fullRanges.reduce((count, range) => count + range.last - range.first, 0) <= WORKSHEET_PAINT_BUDGET) {
    addPaintRange(from, to, fullRanges);
  } else {
    // A single comment or literal can contain thousands of hits. Paint around the visible
    // columns on each visible row instead of splitting all its characters into DOM nodes.
    for (const range of viewportRanges) {
      const start = Math.max(from, range.start);
      const end = Math.min(to, range.end);
      if (start < end) addPaintRange(start, end, slices(start, end));
    }
  }
  // A navigation jump needs the active node even when it's horizontally offscreen.
  const activeHit = search[active];
  if (activeHit && activeHit.start < to && activeHit.end > from) {
    add(Math.max(from, activeHit.start), Math.min(to, activeHit.end), activeLayer);
  }
  events.sort((a, b) => a.offset - b.offset || Number(a.open) - Number(b.open));

  const decorations: Decoration[] = [];
  const layers = new Map<number, Event>();
  let start = from;
  for (const event of events) {
    if (event.offset > start && layers.size) {
      // Most recently added mark wins where colors overlap; Find stays independent.
      let latest = -1;
      for (const item of layers.values()) if (item.color && item.layer > latest) latest = item.layer;
      const color = layers.get(latest)?.color;
      const find = layers.has(activeLayer) ? "active" : layers.has(searchLayer) ? "match" : undefined;
      const previous = decorations.at(-1);
      if (previous?.end === start && previous.color === color && previous.find === find) previous.end = event.offset;
      else decorations.push({ start, end: event.offset, color, find });
    }
    start = event.offset;
    if (event.open) layers.set(event.layer, event);
    else layers.delete(event.layer);
  }
  return decorations;
}
