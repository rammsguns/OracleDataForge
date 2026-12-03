import HorizontalScrollbar from "./HorizontalScrollbar";
import { useCodeCompletion } from "./useCodeCompletion";
import { useEditorUndo } from "./useEditorUndo";
import { useEditorTools } from "./EditorTools";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Highlighter, Search } from "lucide-react";
import { tokenize } from "../utils/sql";
import { useHighlightWindow } from "../utils/highlightWindow";
import { MARK_COLORS, WORKSHEET_PAINT_BUDGET, selectedWorksheetWord, worksheetDecorations, worksheetMatches, worksheetViewportRanges, type MarkColor, type WorksheetFindState, type WorksheetMark } from "../utils/worksheetMarks";

const CLS: Record<string, string> = {
  kw: "text-[var(--syn-kw)] font-semibold",
  fn: "text-[var(--syn-fn)]",
  str: "text-[var(--syn-str)]",
  num: "text-[var(--syn-num)]",
  cmt: "text-[var(--syn-cmt)] italic",
  op: "text-[var(--syn-op)]",
  ident: "",
  ws: "",
};


export default function SqlEditor({
  value,
  onChange,
  errorLine,
  onRun,
  onSelectionChange,
  historyKey,
  find,
  onFindChange,
}: {
  value: string;
  onChange: (v: string) => void;
  errorLine?: number | null;
  onRun?: () => void;
  onSelectionChange?: (start: number, end: number) => void;
  historyKey?: string;
  find: WorksheetFindState;
  onFindChange: (next: WorksheetFindState) => void;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const findId = useId();
  const { query, color, marks } = find;
  const [navigation, setNavigation] = useState<{ matches: ReturnType<typeof worksheetMatches>; index: number }>();

  const editor = useEditorTools(value, taRef, errorLine);
  const LINE_H = editor.lineHeight;
  const preRef = useRef<HTMLPreElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const undoHistory = useEditorUndo({ value, onChange, taRef, historyKey });
  const completion = useCodeCompletion(taRef, value, undoHistory.recordChange);

  const lines = useMemo(() => value.split("\n"), [value]);
  const lineOffsets = useMemo(() => {
    let offset = 0;
    return lines.map(line => {
      const start = offset;
      offset += line.length + 1;
      return start;
    });
  }, [lines]);
  const tokens = useMemo(() => tokenize(value), [value]);
  // a pasted migration script is as big as a dictionary package — same treatment
  const { windowed, syncWindow } = useHighlightWindow(value, tokens, taRef, LINE_H);

  const matches = useMemo(() => worksheetMatches(value, query), [value, query]);
  const markedMatches = useMemo(() => marks.map(mark => ({
    color: mark.color, matches: worksheetMatches(value, mark.text, mark.mode),
  })), [marks, value]);
  const activeIndex = navigation?.matches === matches ? navigation.index : -1;
  const [viewport, setViewport] = useState({ top: 0, left: 0, height: 0, width: 0, cellWidth: editor.fontSize * 0.6, font: "" });
  const captureViewport = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    const sample = measureRef.current;
    const width = sample?.getBoundingClientRect().width;
    const font = sample ? `${editor.fontSize}px ${window.getComputedStyle(sample).fontFamily}` : "";
    const next = { top: ta.scrollTop, left: ta.scrollLeft, height: ta.clientHeight, width: ta.clientWidth,
      cellWidth: width ? width / 16 : editor.fontSize * 0.6, font };
    setViewport(prev => prev.top === next.top && prev.left === next.left && prev.height === next.height &&
      prev.width === next.width && prev.cellWidth === next.cellWidth && prev.font === font ? prev : next);
  }, [editor.fontSize]);
  const pendingScroll = useRef<typeof navigation>(undefined);
  const possibleDenseMarks = markedMatches.reduce((count, mark) => count + mark.matches.length, matches.length) > WORKSHEET_PAINT_BUDGET;
  const visibleTokens = windowed?.mid ?? tokens;
  const startOffset = windowed?.head.length ?? 0;
  const endOffset = value.length - (windowed?.tail.length ?? 0);
  const measureText = useMemo(() => {
    if (!possibleDenseMarks || !viewport.font) return undefined;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return undefined;
    context.font = viewport.font;
    return (text: string) => context.measureText(text).width;
  }, [possibleDenseMarks, viewport.font]);
  const viewportRanges = useMemo(() => possibleDenseMarks ? worksheetViewportRanges(lines, lineOffsets, LINE_H, viewport, measureText) : [],
    [possibleDenseMarks, lines, lineOffsets, LINE_H, viewport, measureText]);
  const decorations = useMemo(() => worksheetDecorations(markedMatches, matches, activeIndex, startOffset, endOffset, viewportRanges),
    [markedMatches, matches, activeIndex, startOffset, endOffset, viewportRanges]);

  useEffect(() => {
    const ta = taRef.current;
    if (!possibleDenseMarks || !ta) return;
    const observer = new ResizeObserver(captureViewport);
    observer.observe(ta);
    return () => observer.disconnect();
  }, [possibleDenseMarks, captureViewport]);

  const addMark = (text: string, mode: WorksheetMark["mode"]) => {
    onFindChange({ ...find, marks: [
      ...marks.filter(mark => mark.mode !== mode || mark.text.toLowerCase() !== text.toLowerCase()),
      { text, mode, color },
    ] });
  };

  const renderTokens = () => {
    let offset = startOffset;
    let index = 0;
    return visibleTokens.map((token, i) => {
      const start = offset;
      offset += token.text.length;
      while (index < decorations.length && decorations[index].end <= start) index++;
      if (index === decorations.length || decorations[index].start >= offset) {
        return <span key={i} className={CLS[token.cls]}>{token.text}</span>;
      }
      const parts: ReactNode[] = [];
      let cursor = start;
      while (index < decorations.length && decorations[index].start < offset) {
        const { start: markStart, end: markEnd, color: markColor, find } = decorations[index];
        const end = Math.min(offset, markEnd);
        if (cursor < markStart) parts.push(token.text.slice(cursor - start, markStart - start));
        parts.push(
          <span key={cursor} data-worksheet-mark={markColor} data-worksheet-find={find}
            style={markColor ? { "--worksheet-mark-color": MARK_COLORS[markColor] } as CSSProperties : undefined}>
            {token.text.slice(Math.max(cursor, markStart) - start, end - start)}
          </span>,
        );
        cursor = end;
        if (markEnd > offset) break;
        index++;
      }
      if (cursor < offset) parts.push(token.text.slice(cursor - start));
      return <span key={i} className={CLS[token.cls]}>{parts}</span>;
    });
  };

  const syncScroll = () => {
    if (!taRef.current) return;
    if (preRef.current) {
      preRef.current.scrollTop = taRef.current.scrollTop;
      preRef.current.scrollLeft = taRef.current.scrollLeft;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = taRef.current.scrollTop;
    if (possibleDenseMarks) captureViewport();
    syncWindow();
  };

  // Re-mirror after every commit: when the coloured window moves React replaces the
  // highlight layer's children, and the browser can clamp its scrollTop mid-swap,
  // leaving the colours offset from the text. The textarea is the source of truth.
  useEffect(syncScroll);

  const navigateFind = (direction: 1 | -1) => {
    const ta = taRef.current;
    if (!ta || !matches.length) return;
    const index = activeIndex < 0
      ? direction === 1 ? 0 : matches.length - 1
      : (activeIndex + direction + matches.length) % matches.length;
    const request = { matches, index };
    const { start } = matches[index];
    pendingScroll.current = request;
    setNavigation(request);
    // Keep the Find control focused, but move the worksheet execution caret to the hit.
    ta.setSelectionRange(start, start);
    undoHistory.syncSelection();
    onSelectionChange?.(start, start);
    const line = value.slice(0, start).split("\n").length;
    ta.scrollTop = Math.max(0, (line - 1) * LINE_H + 10 - ta.clientHeight / 2);
    syncScroll();
  };

  // The overlay has the exact horizontal position, including tabs and syntax styling.
  useEffect(() => {
    const ta = taRef.current;
    const hit = preRef.current?.querySelector('[data-worksheet-find="active"]');
    if (!ta || !hit || !navigation || navigation !== pendingScroll.current) return;
    pendingScroll.current = undefined;
    const viewport = ta.getBoundingClientRect();
    const left = hit.getBoundingClientRect().left - viewport.left;
    if (left < 12 || left >= ta.clientWidth - 12) {
      ta.scrollLeft += left - 12;
      syncScroll();
    }
  }, [navigation, windowed]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (undoHistory.onKeyDown(e)) {
      completion.close();
      return;
    }
    if (completion.onKeyDown(e)) return;
    if (e.key === "Tab") {
      e.preventDefault();
      const ta = e.currentTarget;
      const { selectionStart: s, selectionEnd: en } = ta;
      undoHistory.recordChange(value.slice(0, s) + "  " + value.slice(en), {
        discrete: true,
        selectionStart: s + 2,
        selectionEnd: s + 2,
      });
      requestAnimationFrame(() => { ta.selectionStart = ta.selectionEnd = s + 2; });
    }
  };

  const sharedStyle: CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: editor.fontSize,
    lineHeight: `${LINE_H}px`,
    tabSize: 2,
    padding: "10px 12px",
    whiteSpace: "pre",
    wordWrap: "normal",
  };

  return (
    <div className="relative h-full min-h-0 min-w-0 w-full flex flex-col bg-panel2 font-mono text-[13px] overflow-hidden" style={editor.style}
      onKeyDown={e => {
        const modifier = e.ctrlKey || e.metaKey;
        if (modifier && e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          if (!e.nativeEvent.isComposing) onRun?.();
          return;
        }
        if (modifier && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
          e.preventDefault();
          findRef.current?.focus();
          findRef.current?.select();
        }
        if (e.key === "F3" && !modifier && !e.altKey) {
          e.preventDefault();
          navigateFind(e.shiftKey ? -1 : 1);
        }
      }}>
      {editor.toolbar}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-bdrsoft bg-panel px-3 py-1 font-sans text-[12px]" role="search" aria-label="Worksheet Find">
        <label htmlFor={findId} className="flex items-center gap-1 text-mute" title="Find (Ctrl+F or Cmd+F)">
          <Search size={13} aria-hidden /> Find
        </label>
        <input id={findId} ref={findRef} value={query} onChange={e => onFindChange({ ...find, query: e.target.value })}
          onKeyDown={e => {
            if (e.key === "Escape") taRef.current?.focus();
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey) {
              e.preventDefault();
              navigateFind(e.shiftKey ? -1 : 1);
            }
          }}
          className="h-6 min-w-24 w-40 rounded border border-bdr bg-panel2 px-2 text-ink" />
        <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!matches.length}
          className="rounded p-1 hover:bg-panel3 disabled:opacity-40" onClick={() => navigateFind(-1)}><ArrowUp size={13} /></button>
        <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={!matches.length}
          className="rounded p-1 hover:bg-panel3 disabled:opacity-40" onClick={() => navigateFind(1)}><ArrowDown size={13} /></button>
        <span className="text-mute whitespace-nowrap" role="status">
          {query && (activeIndex < 0 ? `${matches.length.toLocaleString()} matches` : `${(activeIndex + 1).toLocaleString()} of ${matches.length.toLocaleString()}`)}
        </span>
        <label className="flex items-center gap-1 whitespace-nowrap text-mute" title="Color for Mark all and double-clicked words">
          <span aria-hidden className="size-2.5 rounded-sm" style={{ backgroundColor: MARK_COLORS[color] }} />
          Mark color
          <select value={color} onChange={e => onFindChange({ ...find, color: e.target.value as MarkColor })} className="rounded border border-bdr bg-panel2 px-1 text-ink">
            {Object.keys(MARK_COLORS).map(name => <option key={name}>{name}</option>)}
          </select>
        </label>
        <button type="button" disabled={!matches.length} title="Keep all Find matches marked in this color. Double-click a word to mark words that contain it."
          className="flex items-center gap-1 rounded border border-bdr px-1.5 py-0.5 hover:bg-panel3 disabled:opacity-40" onClick={() => addMark(query, "text")}>
          <Highlighter size={13} aria-hidden /> Mark all
        </button>
        <button type="button" disabled={!marks.length} className="rounded px-1.5 py-0.5 hover:bg-panel3 disabled:opacity-40" onClick={() => onFindChange({ ...find, marks: [] })}>
          Clear marks
        </button>
      </div>
      <div className="relative flex flex-1 min-h-0 min-w-0 overflow-hidden" style={{ background: 'var(--editor-bg, var(--panel2))' }}>
      {/* gutter */}
      <div
        ref={gutterRef}
        aria-hidden
        className="w-11 shrink-0 overflow-hidden text-right pr-2 select-none border-r border-bdrsoft bg-panel"
        style={{ ...sharedStyle, width: Math.max(44, String(lines.length).length * editor.fontSize * 0.65 + 16), padding: "10px 8px 10px 0" }}
      >
        {lines.map((_, i) => (
          <div key={i} className={editor.gutterClass(i + 1)}>
            {i + 1}
          </div>
        ))}
      </div>

      <div className="relative flex-1 min-w-0">
        {possibleDenseMarks && <span ref={measureRef} aria-hidden className="invisible absolute pointer-events-none"
          style={{ fontFamily: sharedStyle.fontFamily, fontSize: sharedStyle.fontSize }}>0000000000000000</span>}
        {/* highlight layer */}
        <pre ref={preRef} aria-hidden className="absolute inset-0 overflow-hidden m-0 pointer-events-none text-ink" style={{ ...sharedStyle, color: 'var(--editor-fg, var(--ink))' }}>
          {errorLine != null && (
            <div
              className="absolute left-0 right-0 bg-err/10 border-l-2 border-err"
              style={{ top: (errorLine - 1) * LINE_H + 10, height: LINE_H }}
            />
          )}
          <code>
            {windowed?.head}
            {renderTokens()}
            {windowed?.tail}
            {"\n"}
          </code>
        </pre>
        {/* input layer */}
        <textarea
          ref={taRef}
          value={value}
          {...completion.inputProps}
          onKeyDown={onKeyDown}
          onDoubleClick={e => {
            const { selectionStart, selectionEnd } = e.currentTarget;
            const word = selectedWorksheetWord(value, selectionStart, selectionEnd);
            if (word) addMark(word, "word");
          }}
          onSelect={e => { undoHistory.syncSelection(); onSelectionChange?.(e.currentTarget.selectionStart, e.currentTarget.selectionEnd); }}
          onScroll={() => { syncScroll(); completion.close(); }}
          wrap="off"
          spellCheck={false}
          aria-label="SQL editor"
          title="Code suggestions: Ctrl+Space"
          className="worksheet-sql-input absolute inset-0 w-full h-full resize-none bg-transparent text-transparent caret-[var(--accent)] outline-none"
          style={sharedStyle}
        />
        {completion.popup}
      </div>
      </div>
      <HorizontalScrollbar target={taRef} contentKey={value} />
      {editor.problems}
    </div>
  );
}
