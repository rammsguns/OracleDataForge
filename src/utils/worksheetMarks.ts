export const MARK_COLORS = {
  Yellow: "#e9ae28",
  Green: "#48ba77",
  Blue: "#509fee",
  Pink: "#ed75a8",
  Purple: "#a589f3",
} as const;

export type MarkColor = keyof typeof MARK_COLORS;
export type WorksheetMark = { text: string; mode: "text" | "word"; color: MarkColor };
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

export function worksheetDecorations(
  marks: { color: MarkColor; matches: Match[] }[],
  search: Match[],
  active: number,
  from: number,
  to: number,
  viewportStart: number,
): Decoration[] {
  if (from >= to) return [];
  const layersToPaint = [...marks, { matches: search, color: undefined }];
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
  const slices = () => layersToPaint.map(({ matches }) => ({
    first: boundary(matches, "end", from + 1),
    last: boundary(matches, "start", to),
  }));
  let ranges = slices();
  const visibleFrom = from;
  const visibleTo = to;
  const activeHit = search[active];
  const activeIsVisible = activeHit && activeHit.start < to && activeHit.end > from;
  if (ranges.reduce((count, range) => count + range.last - range.first, 0) > WORKSHEET_PAINT_BUDGET) {
    // One long literal or comment can contain thousands of hits within a single syntax token.
    // Keep the decorated text near the viewport, while always painting the active Find hit.
    from = Math.min(to - 1, Math.max(from, viewportStart - 500));
    to = Math.min(to, from + WORKSHEET_PAINT_BUDGET);
    ranges = slices();
  }
  type Event = { offset: number; layer: number; color?: MarkColor; find?: Decoration["find"]; open: boolean };
  const events: Event[] = [];
  const add = (start: number, end: number, layer: number, color?: MarkColor, find?: Decoration["find"]) => {
    events.push({ offset: start, layer, color, find, open: true });
    events.push({ offset: end, layer, open: false });
  };
  layersToPaint.forEach(({ matches, color }, layer) => {
    const { first, last } = ranges[layer];
    for (let i = first; i < last; i++) {
      const { start, end } = matches[i];
      add(Math.max(start, from), Math.min(end, to), layer, color, color ? undefined : i === active ? "active" : "match");
    }
  });
  if (activeIsVisible && (activeHit.start < from || activeHit.end > to)) {
    // Paint just the missing portion of the active hit, without duplicating a layer.
    if (Math.max(visibleFrom, activeHit.start) < from) add(Math.max(visibleFrom, activeHit.start), Math.min(from, activeHit.end), marks.length, undefined, "active");
    if (Math.min(visibleTo, activeHit.end) > to) add(Math.max(to, activeHit.start), Math.min(visibleTo, activeHit.end), marks.length, undefined, "active");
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
      const find = layers.get(marks.length)?.find;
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
