import SearchInput from "./SearchInput";
import HorizontalScrollbar from "./HorizontalScrollbar";
import { useCodeCompletion } from "./useCodeCompletion";
import { useEditorUndo } from "./useEditorUndo";
import { CODE_INDENT_HINT, CODE_INDENT_WIDTH, useEditorIndentation } from "./useEditorIndentation";
import { useEditorTools } from "./EditorTools";
import { useSqlReading } from "./useSqlReading";
import { objectDdlHint, useEditorObjectDdl, type OpenObjectDdl } from "./useEditorObjectDdl";
import { FoldedSqlEditor, SqlFoldToggle, useSqlFolding } from "./SqlFolding";
import type { FoldedSqlControl, FoldedSqlPaint } from "./FoldedSqlEditor";
import { worksheetFoldKey } from "../utils/sqlFoldPreferences";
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
  onOpenObjectDdl,
  onSelectionChange,
  historyKey,
  fileName,
  find,
  onFindChange,
}: {
  value: string;
  onChange: (v: string) => void;
  errorLine?: number | null;
  onRun?: () => void;
  onOpenObjectDdl?: OpenObjectDdl;
  onSelectionChange?: (start: number, end: number) => void;
  historyKey?: string;
  fileName?: string;
  find: WorksheetFindState;
  onFindChange: (next: WorksheetFindState) => void;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const foldedEditor = useRef<FoldedSqlControl>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const findId = useId();
  const { query, color, marks } = find;
  const [navigation, setNavigation] = useState<{ matches: ReturnType<typeof worksheetMatches>; index: number }>();

  const focusEditor = () => {
    if (foldedEditor.current) foldedEditor.current.focus();
    else taRef.current?.focus();
  };
  const editor = useEditorTools(value, taRef, errorLine, offset => foldedEditor.current?.select(offset, offset) ?? false);
  const LINE_H = editor.lineHeight;
  const storageKey = historyKey ? worksheetFoldKey(historyKey) : undefined;
  const folding = useSqlFolding({ source: value, worksheet: true, storageKey, fileName, textarea: taRef, lineHeight: LINE_H });
  const preRef = useRef<HTMLPreElement>(null);
  const objectDdl = useEditorObjectDdl(value, onOpenObjectDdl, true, offset => jumpToRoutine(offset));
  const measureRef = useRef<HTMLSpanElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const undoHistory = useEditorUndo({ value, onChange, taRef, historyKey,
    restoreSelection: (start, end) => foldedEditor.current?.restore(start, end) ?? false,
  });
  const completion = useCodeCompletion(taRef, value, undoHistory.recordChange);
  const indentation = useEditorIndentation(value, (next, meta) => {
    undoHistory.syncSelection();
    undoHistory.recordChange(next, meta);
  });
  const reading = useSqlReading({
    value, worksheet: true, textarea: taRef, overlay: preRef, lineHeight: LINE_H,
    syncScroll: () => syncScroll(),
    navigateFolded: (start, end) => foldedEditor.current?.select(start, end) ?? false,
    onNavigate: (start, end) => { undoHistory.syncSelection(); onSelectionChange?.(start, end); },
  });

  const lines = useMemo(() => value.split("\n"), [value]);
  const gutterWidth = Math.max(62, String(lines.length).length * editor.fontSize * 0.65 + 32);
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

  const paintFoldedMarks = useCallback<FoldedSqlPaint>((from, to, visible) =>
    worksheetDecorations(markedMatches, matches, activeIndex, from, to, visible).map(mark => {
      const attributes: Record<string, string> = {};
      if (mark.find) attributes["data-worksheet-find"] = mark.find;
      if (mark.color) {
        attributes["data-worksheet-mark"] = mark.color;
        attributes.style = "--worksheet-mark-color:" + MARK_COLORS[mark.color];
      }
      return { start: mark.start, end: mark.end, attributes };
    }), [markedMatches, matches, activeIndex]);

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
        return <span key={i} className={CLS[token.cls]}>{reading.paint(token.text, start)}</span>;
      }
      const parts: ReactNode[] = [];
      let cursor = start;
      while (index < decorations.length && decorations[index].start < offset) {
        const { start: markStart, end: markEnd, color: markColor, find } = decorations[index];
        const end = Math.min(offset, markEnd);
        if (cursor < markStart) parts.push(reading.paint(token.text.slice(cursor - start, markStart - start), cursor));
        parts.push(
          <span key={cursor} data-worksheet-mark={markColor} data-worksheet-find={find}
            style={markColor ? { "--worksheet-mark-color": MARK_COLORS[markColor] } as CSSProperties : undefined}>
            {reading.paint(value.slice(Math.max(cursor, markStart), end), Math.max(cursor, markStart))}
          </span>,
        );
        cursor = end;
        if (markEnd > offset) break;
        index++;
      }
      if (cursor < offset) parts.push(reading.paint(token.text.slice(cursor - start), cursor));
      return <span key={i} className={CLS[token.cls]}>{parts}</span>;
    });
  };

  const syncScroll = () => {
    if (!taRef.current) return;
    folding.syncGuides(taRef.current);
    if (preRef.current) {
      preRef.current.scrollTop = taRef.current.scrollTop;
      preRef.current.style.setProperty("--sql-editor-scroll-left", taRef.current.scrollLeft + "px");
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

  const jumpToRoutine = (offset: number) => {
    if (foldedEditor.current?.select(offset, offset)) return;
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    const caret = reading.toCaretOffset(offset);
    ta.setSelectionRange(caret, caret);
    reading.syncCaret(ta);
    undoHistory.syncSelection();
    onSelectionChange?.(offset, offset);
    const line = value.slice(0, offset).split("\n").length;
    ta.scrollTop = Math.max(0, (line - 1) * LINE_H + 10 - ta.clientHeight / 2);
    syncScroll();
  };

  const navigateFind = (direction: 1 | -1) => {
    const ta = taRef.current;
    if (!ta || !matches.length) return;
    const index = activeIndex < 0
      ? direction === 1 ? 0 : matches.length - 1
      : (activeIndex + direction + matches.length) % matches.length;
    const request = { matches, index };
    const { start } = matches[index];
    if (foldedEditor.current?.select(start, start, false)) {
      setNavigation(request);
      return;
    }
    pendingScroll.current = request;
    setNavigation(request);
    // Keep the Find control focused, but move the worksheet execution caret to the hit.
    const caret = reading.toCaretOffset(start);
    ta.setSelectionRange(caret, caret);
    reading.syncCaret(ta);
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
    indentation.onKeyDown(e);
  };

  const sharedStyle: CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: editor.fontSize,
    lineHeight: `${LINE_H}px`,
    tabSize: CODE_INDENT_WIDTH,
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
      {editor.toolbar(<>{reading.controls}
        {folding.active && <button type="button" className="hover:underline" onClick={folding.resume}>Expand all</button>}
      </>)}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-bdrsoft bg-panel px-3 py-1 font-sans text-[12px]" role="search" aria-label="Worksheet Find">
        <label htmlFor={findId} className="flex items-center gap-1 text-mute" title="Find (Ctrl+F or Cmd+F)">
          <Search size={13} aria-hidden /> Find
        </label>
        <SearchInput historyKey="worksheet-find" id={findId} ref={findRef} value={query} onChange={e => onFindChange({ ...find, query: e.target.value })}
          onKeyDown={e => {
            if (e.key === "Escape") focusEditor();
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
        hidden={folding.active}
        className="w-11 shrink-0 overflow-hidden text-right pr-2 select-none border-r border-bdrsoft bg-panel"
        style={{ ...sharedStyle, width: gutterWidth, padding: "10px 8px 10px 0" }}
      >
        {lines.map((_, i) => {
          const range = folding.ranges.get(i);
          return <div key={i} className={"sql-fold-gutter-row " + editor.gutterClass(i + 1)} data-sql-current-line={i + 1 === reading.line || undefined}>
            <span aria-hidden>{i + 1}</span>
            {range && <SqlFoldToggle range={range} collapsed={false} onToggle={folding.collapse} />}
          </div>;
        })}
      </div>

      <div className="relative flex-1 min-w-0" inert={folding.active} style={folding.active ? { opacity: 0, pointerEvents: "none" } : undefined}>
        {possibleDenseMarks && <span ref={measureRef} aria-hidden className="invisible absolute pointer-events-none"
          style={{ fontFamily: sharedStyle.fontFamily, fontSize: sharedStyle.fontSize }}>0000000000000000</span>}
        {/* highlight layer */}
        {!folding.active && <pre ref={preRef} aria-hidden className="absolute inset-0 overflow-hidden m-0 pointer-events-none text-ink" style={{ ...sharedStyle, color: 'var(--editor-fg, var(--ink))' }}>
          {reading.lineHighlight}
          {folding.guides}
          {errorLine != null && (
            <div
              className="absolute left-0 right-0 bg-err/10 border-l-2 border-err"
              style={{ top: (errorLine - 1) * LINE_H + 10, height: LINE_H }}
            />
          )}
          <code className="relative">
            {windowed?.head}
            {renderTokens()}
            {windowed?.tail}
            {"\n"}
          </code>
        </pre>}
        {/* input layer */}
        <textarea
          ref={taRef}
          value={value}
          {...completion.inputProps}
          onKeyDown={onKeyDown}
          onKeyUp={e => reading.syncCaret(e.currentTarget)}
          tabIndex={folding.active ? -1 : undefined}
          onFocus={e => reading.syncCaret(e.currentTarget)}
          onClick={e => {
            completion.inputProps.onClick();
            reading.syncCaret(e.currentTarget);
            objectDdl.textarea(e, preRef.current, reading.toSourceOffset);
          }}
          onContextMenu={e => objectDdl.textarea(e, preRef.current, reading.toSourceOffset)}
          onBlur={() => { completion.inputProps.onBlur(); indentation.onBlur(); }}
          onDoubleClick={e => {
            const { selectionStart, selectionEnd } = e.currentTarget;
            const word = selectedWorksheetWord(value, reading.toSourceOffset(selectionStart), reading.toSourceOffset(selectionEnd));
            if (word) addMark(word, "word");
          }}
          onSelect={e => {
            reading.syncCaret(e.currentTarget);
            undoHistory.syncSelection();
            const { selectionStart, selectionEnd } = e.currentTarget;
            onSelectionChange?.(reading.toSourceOffset(selectionStart), reading.toSourceOffset(selectionEnd));
          }}
          onScroll={() => { syncScroll(); completion.close(); }}
          wrap="off"
          spellCheck={false}
          aria-label="SQL editor"
          title={`Code suggestions: Ctrl+Space. ${CODE_INDENT_HINT} ${objectDdlHint}`}
          className="worksheet-sql-input absolute inset-0 w-full h-full resize-none bg-transparent text-transparent caret-[var(--accent)] outline-none"
          style={sharedStyle}
        />
        {completion.popup}
      </div>
      {folding.active && folding.initialFolds && <FoldedSqlEditor key={storageKey} value={value} worksheet ariaLabel={"SQL editor (folded)"}
        initialFolds={folding.initialFolds} entry={folding.entry} focusOnMount={folding.focusOnMount}
        onUnmount={folding.rememberViewport}
        onFoldChange={folding.remember} control={foldedEditor}
        classes={CLS} fontSize={editor.fontSize} lineHeight={LINE_H} paintMarks={paintFoldedMarks}
        errorLine={errorLine} lineIssues={editor.lineIssues}
        onEdit={(next, previous, selection) => {
          undoHistory.syncRange(previous.from, previous.to);
          undoHistory.recordChange(next, { discrete: true, selectionStart: selection.from, selectionEnd: selection.to });
        }}
        onSelection={({ anchor, head, sourceStart, sourceEnd }) => {
          const ta = taRef.current;
          if (ta) ta.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), head < anchor ? "backward" : "forward");
          reading.syncCaret();
          undoHistory.syncRange(Math.min(anchor, head), Math.max(anchor, head));
          onSelectionChange?.(sourceStart, sourceEnd);
        }}
        onObjectPointer={objectDdl.pointer}
        onDoubleClick={(start, end) => {
          const word = selectedWorksheetWord(value, start, end);
          if (word) addMark(word, "word");
        }}
        onUnfoldLast={folding.resume}
        onKeyDown={event => { undoHistory.onKeyDown(event); }} />}
      </div>
      {!folding.active && <HorizontalScrollbar target={taRef} contentKey={value} />}
      {editor.problems}
      {objectDdl.menu}
    </div>
  );
}
