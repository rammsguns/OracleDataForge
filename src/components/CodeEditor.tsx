import SearchInput from "./SearchInput";
import HorizontalScrollbar from "./HorizontalScrollbar";
import { useCodeCompletion } from "./useCodeCompletion";
import { useEditorUndo } from "./useEditorUndo";
import { CODE_INDENT_HINT, CODE_INDENT_WIDTH, plsqlNewline, useEditorIndentation } from "./useEditorIndentation";
import { useEditorTools } from "./EditorTools";
import { useSqlReading } from "./useSqlReading";
import { objectDdlHint, useEditorObjectDdl, type OpenObjectDdl } from "./useEditorObjectDdl";
import { FoldedSqlEditor, SqlFoldToggle, useSqlFolding } from "./SqlFolding";
import type { FoldedSqlControl, FoldedSqlPaint } from "./FoldedSqlEditor";
import { plsqlFoldKey } from "../utils/sqlFoldPreferences";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ArrowDown, ArrowUp, CaseSensitive, Highlighter, Regex, Replace, Search, WholeWord } from "lucide-react";
import { tokenize } from "../utils/sql";
import { useHighlightWindow } from "../utils/highlightWindow";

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


export interface CodeEditorHandle {
  /** Move the caret to a 1-based line/column, select to end of line and scroll it into view. */
  goTo: (line: number, col: number) => void;
  goToOffset: (offset: number) => void;
  focus: () => void;
  /** Open the find bar and focus its input — the toolbar Find button, and Ctrl+F from outside. */
  openFind: (withReplace?: boolean) => void;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Editable PL/SQL/SQL editor: gutter, syntax highlight, auto-indent, find & replace,
 *  and imperative goTo() so compilation errors can jump to their line/column. */
const CodeEditor = forwardRef<
  CodeEditorHandle,
  {
    value: string;
    onChange: (v: string) => void;
    readOnly?: boolean;
    /** 1-based line highlighted as the active error */
    errorLine?: number | null;
    /** Ctrl+Enter / Ctrl+S */
    onCompile?: () => void;
    onOpenObjectDdl?: OpenObjectDdl;
    ariaLabel?: string;
    historyKey?: string;
    foldKey?: string;
  }
>(function CodeEditor({ value, onChange, readOnly, errorLine, onCompile, onOpenObjectDdl, ariaLabel, historyKey, foldKey = historyKey }, ref) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const foldedEditor = useRef<FoldedSqlControl>(null);
  const focusEditor = () => {
    if (foldedEditor.current) foldedEditor.current.focus();
    else taRef.current?.focus();
  };
  const editor = useEditorTools(value, taRef, errorLine, offset => foldedEditor.current?.select(offset, offset) ?? false);
  const LINE_H = editor.lineHeight;
  const storageKey = foldKey ? plsqlFoldKey(foldKey) : undefined;
  const folding = useSqlFolding({ source: value, storageKey, textarea: taRef, lineHeight: LINE_H });
  const undoHistory = useEditorUndo({ value, onChange, taRef, readOnly, historyKey,
    restoreSelection: (start, end) => foldedEditor.current?.restore(start, end) ?? false,
  });
  const completion = useCodeCompletion(taRef, value, undoHistory.recordChange, readOnly);
  const indentation = useEditorIndentation(value, (next, meta) => {
    undoHistory.syncSelection();
    undoHistory.recordChange(next, meta);
  });
  const preRef = useRef<HTMLPreElement>(null);
  const objectDdl = useEditorObjectDdl(value, onOpenObjectDdl, false, offset => selectRange(offset, offset));
  const gutterRef = useRef<HTMLDivElement>(null);
  const reading = useSqlReading({
    value, textarea: taRef, overlay: preRef, lineHeight: LINE_H,
    syncScroll: () => syncScroll(),
    navigateFolded: (start, end) => foldedEditor.current?.select(start, end) ?? false,
    onNavigate: undoHistory.syncSelection,
  });
  const findRef = useRef<HTMLInputElement>(null);
  const [fr, setFr] = useState({
    withReplace: false,
    q: "",
    r: "",
    /** SQL Developer's Aa / "" / .* / highlight toggles */
    matchCase: false,
    wholeWord: false,
    regex: false,
    highlightAll: true,
  });
  /** Which match the caret is sitting on, so the bar can say "3 of 12" rather than just "12". */
  const [activeIdx, setActiveIdx] = useState(-1);

  const lines = value.split("\n");
  const gutterWidth = Math.max(62, String(lines.length).length * editor.fontSize * 0.65 + 32);
  const tokens = useMemo(() => tokenize(value), [value]);
  const { windowed, syncWindow } = useHighlightWindow(value, tokens, taRef, LINE_H);
  /**
   * The search as one regular expression, so find, replace and the highlight layer can never
   * disagree about what counts as a hit — they used to: replace-all was hard-coded to `gi`
   * and ignored the search options entirely.
   *
   * A word boundary here is not \b: Oracle identifiers carry $ and # (`v$session`,
   * `dbms_output#`), and \b would happily match inside one.
   */
  const search = useMemo((): { re: RegExp | null; error: boolean } => {
    if (!fr.q) return { re: null, error: false };
    try {
      const body = fr.regex ? fr.q : escapeRe(fr.q);
      // built by concatenation: \w inside a template literal collapses to a literal w
      const src = fr.wholeWord ? "(?<![\\w$#])(?:" + body + ")(?![\\w$#])" : body;
      return { re: new RegExp(src, fr.matchCase ? "g" : "gi"), error: false };
    } catch {
      return { re: null, error: true }; // half-typed regex — say so instead of finding nothing
    }
  }, [fr.q, fr.regex, fr.wholeWord, fr.matchCase]);

  /** Every hit, in document order. Also what the highlight layer paints. */
  const matches = useMemo(() => {
    const re = search.re;
    if (!re) return [] as { start: number; end: number }[];
    const out: { start: number; end: number }[] = [];
    re.lastIndex = 0;
    for (let m = re.exec(value); m; m = re.exec(value)) {
      out.push({ start: m.index, end: m.index + m[0].length });
      if (m[0] === "") re.lastIndex++; // a pattern like `a*` matches empty — do not spin
      if (out.length > 5000) break; // a runaway pattern must not take the editor down with it
    }
    return out;
  }, [search, value]);

  // the old position is meaningless once the query or the text changes
  useEffect(() => setActiveIdx(-1), [search, value]);

  const hits = fr.highlightAll ? matches : [];
  const MATCH_CLS = "bg-warn/25 rounded-[2px]";
  const ACTIVE_CLS = "bg-accent/45 rounded-[2px]";

  const paintFoldedMarks = useCallback<FoldedSqlPaint>((from, to) => matches.flatMap(({ start, end }, index) =>
    (fr.highlightAll || index === activeIdx) && start < end && start < to && end > from
      ? [{ start, end, attributes: { class: index === activeIdx ? ACTIVE_CLS : MATCH_CLS } }]
      : [],
  ), [matches, fr.highlightAll, activeIdx]);

  /**
   * Render the coloured token spans, cutting any token a hit runs through so the match can
   * carry its own background. Splitting here rather than stacking a second overlay keeps one
   * set of glyphs under the textarea — two layers would drift apart the moment either scrolls.
   *
   * `base` is the character offset of the first token, which is non-zero on a big source
   * where only a window around the viewport is coloured.
   */
  const renderTokens = (toks: typeof tokens, base: number): ReactNode[] => {
    const out: ReactNode[] = [];
    let off = base;
    let mi = 0;
    toks.forEach((t, i) => {
      const a = off;
      const b = off + t.text.length;
      off = b;
      while (mi < hits.length && hits[mi].end <= a) mi++;
      if (mi >= hits.length || hits[mi].start >= b) {
        out.push(
          <span key={i} className={CLS[t.cls]}>
            {reading.paint(t.text, a)}
          </span>
        );
        return;
      }
      const parts: ReactNode[] = [];
      let cursor = a;
      let k = 0;
      let j = mi;
      while (cursor < b) {
        const m = j < hits.length ? hits[j] : null;
        if (!m || m.start >= b) {
          parts.push(<span key={k++}>{reading.paint(value.slice(cursor, b), cursor)}</span>);
          break;
        }
        if (m.start > cursor) parts.push(<span key={k++}>{reading.paint(value.slice(cursor, m.start), cursor)}</span>);
        const end = Math.min(m.end, b);
        parts.push(
          <span key={k++} className={j === activeIdx ? ACTIVE_CLS : MATCH_CLS}>
            {reading.paint(value.slice(Math.max(cursor, m.start), end), Math.max(cursor, m.start))}
          </span>
        );
        cursor = end;
        if (m.end <= b) j++; // a hit running past this token stays current for the next one
      }
      out.push(
        <span key={i} className={CLS[t.cls]}>
          {parts}
        </span>
      );
    });
    return out;
  };

  const syncScroll = () => {
    const ta = taRef.current;
    if (!ta) return;
    folding.syncGuides(ta);
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.style.setProperty("--sql-editor-scroll-left", ta.scrollLeft + "px");
      preRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
    syncWindow();
  };

  // Re-mirror after every commit. When the coloured window moves, React replaces the
  // children of the highlight layer; while they are swapped the browser can clamp its
  // scrollTop against a momentarily shorter content, and the colours end up offset from
  // the text under them. The textarea is the source of truth, so just re-apply it.
  useEffect(syncScroll);

  const scrollToLine = (line: number) => {
    const ta = taRef.current;
    if (!ta) return;
    ta.scrollTop = Math.max(0, (line - 1) * LINE_H - ta.clientHeight / 2);
    syncScroll();
  };

  const selectRange = (start: number, end: number) => {
    if (foldedEditor.current?.select(start, end)) return;
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(reading.toCaretOffset(start), reading.toCaretOffset(end));
    reading.syncCaret(ta);
    scrollToLine(value.slice(0, start).split("\n").length);
  };

  useImperativeHandle(ref, () => ({
    goToOffset(offset) { selectRange(offset, offset); },
    goTo(line, col) {
      const l = Math.min(Math.max(1, line), lines.length);
      const lineStart = lines.slice(0, l - 1).reduce((a, s) => a + s.length + 1, 0);
      const lineText = lines[l - 1] ?? "";
      const from = lineStart + Math.min(Math.max(0, col - 1), lineText.length);
      // select from the reported column to the end of the line so the problem area is visible
      selectRange(from, lineStart + lineText.length);
    },
    focus: focusEditor,
    openFind(withReplace = false) {
      setFr((f) => ({ ...f, withReplace: withReplace && !readOnly }));
      requestAnimationFrame(() => findRef.current?.select());
    },
  }));

  /** Step to the next/previous hit from wherever the caret is, wrapping at either end. */
  const doFind = (dir: 1 | -1) => {
    const ta = taRef.current;
    if (!ta || !matches.length) return;
    let next: number;
    if (activeIdx >= 0 && activeIdx < matches.length) {
      // Already sitting on a hit — step by index rather than searching by position. A
      // position search gets stuck on a zero-width match (e.g. from a lookahead like
      // `(?=a)`): selecting one leaves selectionStart === selectionEnd === its own start,
      // so ">= selectionEnd" / "<= selectionStart" finds that same match again instead of
      // advancing, and "next" never moves.
      next = (activeIdx + dir + matches.length) % matches.length;
    } else {
      const start = reading.toSourceOffset(ta.selectionStart);
      const end = reading.toSourceOffset(ta.selectionEnd);
      const i =
        dir === 1
          ? matches.findIndex((m) => m.start >= end)
          : (() => {
              for (let k = matches.length - 1; k >= 0; k--) if (matches[k].end <= start) return k;
              return -1;
            })();
      next = i >= 0 ? i : dir === 1 ? 0 : matches.length - 1; // wrap
    }
    setActiveIdx(next);
    selectRange(matches[next].start, matches[next].end);
  };

  /** Re-derive which hit the caret is on whenever the selection moves outside of `doFind`
   *  (a click, an arrow key) so "3 of 12" keeps describing where the caret actually is. */
  const syncActiveFromCaret = (s: number) => {
    // Exclusive end bound: a caret sitting right after a hit (e.g. having arrowed past it)
    // is not "on" it. `s === m.start` is kept alongside so a zero-width match (an empty
    // regex hit, where start === end) still counts as active for a caret placed on it.
    setActiveIdx(matches.findIndex((m) => s >= m.start && (s < m.end || s === m.start)));
  };

  const doReplace = () => {
    const ta = taRef.current;
    if (!ta || !matches.length || readOnly) return;
    const s = reading.toSourceOffset(ta.selectionStart);
    const e = reading.toSourceOffset(ta.selectionEnd);
    // replace only when the selection *is* a hit; otherwise this click just moves to one
    const hit = matches.find((m) => m.start === s && m.end === e);
    if (!hit) return doFind(1);
    const caret = hit.start + fr.r.length;
    undoHistory.recordChange(value.slice(0, hit.start) + fr.r + value.slice(hit.end), {
      discrete: true,
      selectionStart: caret,
      selectionEnd: caret,
    });
    requestAnimationFrame(() => {
      const offset = value.slice(0, hit.start).replace(/\r\n/g, "\n").length + fr.r.replace(/\r\n/g, "\n").length;
      ta.setSelectionRange(offset, offset);
      doFind(1);
    });
  };

  const doReplaceAll = () => {
    const re = search.re;
    if (!re || readOnly) return;
    re.lastIndex = 0;
    // in regex mode $1 &c. in the replacement are the user's to use, exactly as SQL Developer
    undoHistory.recordChange(value.replace(re, fr.r), { discrete: true });
  };

  const insertAt = (text: string, s: number, e: number, caret: number) => {
    undoHistory.recordChange(value.slice(0, s) + text + value.slice(e), {
      discrete: true,
      selectionStart: caret,
      selectionEnd: caret,
    });
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) ta.selectionStart = ta.selectionEnd = caret;
    });
  };

  const handleEditorShortcut = (e: React.KeyboardEvent<HTMLElement>) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "h")) {
      e.preventDefault();
      setFr((f) => ({ ...f, withReplace: e.key === "h" && !readOnly }));
      requestAnimationFrame(() => findRef.current?.focus());
      return true;
    }
    if (e.key === "F3") {
      e.preventDefault();
      doFind(e.shiftKey ? -1 : 1);
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "Enter" || e.key === "s")) {
      e.preventDefault();
      // React listens at the root, so without this the native event still reaches App's
      // window handler and Ctrl+S *also* downloads worksheet.sql — a different file than
      // the one being edited — and toasts a success for it
      e.stopPropagation();
      onCompile?.();
      return true;
    }
    return false;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (undoHistory.onKeyDown(e)) {
      completion.close();
      return;
    }
    if (completion.onKeyDown(e)) return;
    if (handleEditorShortcut(e)) return;
    if (readOnly) return;
    if (indentation.onKeyDown(e)) return;
    const ta = e.currentTarget;
    if (e.key === "Enter") {
      e.preventDefault();
      const s = ta.selectionStart;
      const lineStart = value.lastIndexOf("\n", s - 1) + 1;
      const newline = plsqlNewline(value.slice(lineStart, s));
      insertAt(newline, s, ta.selectionEnd, s + newline.length);
    }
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
    <div className="h-full flex flex-col min-h-0 bg-panel2 font-mono text-[13px] overflow-hidden" style={editor.style}>
      {editor.toolbar(<>{reading.controls}
        {folding.active && <button type="button" className="hover:underline" onClick={folding.resume}>Expand all</button>}
      </>)}
      {/* Find & replace strip. Always on screen, the way SQL Developer keeps its search
          visible, rather than a popover that only a keyboard shortcut could summon. */}
      <div className="shrink-0 flex flex-col gap-1 px-2 py-1.5 border-b border-bdrsoft bg-panel font-sans">
        <div className="flex items-center gap-1 flex-wrap">
          <Search size={13} className="text-mute shrink-0" aria-hidden />
          <SearchInput historyKey="object-editor-find"
            ref={findRef}
            value={fr.q}
            onChange={(e) => setFr((f) => ({ ...f, q: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                doFind(e.shiftKey ? -1 : 1);
              }
              // the strip does not close, so Escape just hands typing back to the code
              if (e.key === "Escape") focusEditor();
            }}
            placeholder="Find…"
            aria-label="Find text"
            className="h-6.5 w-52 px-2 rounded bg-panel2 border border-bdr text-[12px] placeholder:text-mute focus:border-accent focus:outline-none"
          />
          <span
            className={`text-[10px] w-16 text-center tabular-nums ${search.error ? "text-err" : "text-mute"}`}
            aria-live="polite"
          >
            {!fr.q
              ? ""
              : search.error
                ? "bad regex"
                : !matches.length
                  ? "no results"
                  : activeIdx < 0
                    ? `${matches.length} results`
                    : `${activeIdx + 1} of ${matches.length}`}
          </span>
          <button type="button" aria-label="Find previous (Shift+Enter)" title="Find previous" className="p-1 rounded text-mute hover:text-ink hover:bg-panel3" onClick={() => doFind(-1)}>
            <ArrowUp size={12} />
          </button>
          <button type="button" aria-label="Find next (Enter)" title="Find next" className="p-1 rounded text-mute hover:text-ink hover:bg-panel3" onClick={() => doFind(1)}>
            <ArrowDown size={12} />
          </button>
          {!readOnly && (
            <button
              type="button"
              aria-label="Toggle replace"
              aria-pressed={fr.withReplace}
              title="Replace (Ctrl+H)"
              className={`p-1 rounded hover:bg-panel3 ${fr.withReplace ? "bg-accentdim text-accenthi" : "text-mute hover:text-ink"}`}
              onClick={() => setFr((f) => ({ ...f, withReplace: !f.withReplace }))}
            >
              <Replace size={12} />
            </button>
          )}
          <span aria-hidden className="w-px h-4 bg-bdr mx-0.5" />
          {(
            [
              ["matchCase", CaseSensitive, "Match case"],
              ["wholeWord", WholeWord, "Whole word only"],
              ["regex", Regex, "Use a regular expression"],
              ["highlightAll", Highlighter, "Highlight every match"],
            ] as const
          ).map(([key, Icon, label]) => (
            <button
              key={key}
              type="button"
              aria-label={label}
              aria-pressed={fr[key]}
              title={label}
              className={`p-1 rounded hover:bg-panel3 ${fr[key] ? "bg-accentdim text-accenthi" : "text-mute hover:text-ink"}`}
              onClick={() => setFr((f) => ({ ...f, [key]: !f[key] }))}
            >
              <Icon size={12} />
            </button>
          ))}
        </div>
        {fr.withReplace && !readOnly && (
          <div className="flex items-center gap-1">
            <Replace size={13} className="text-mute shrink-0" aria-hidden />
            <input
              value={fr.r}
              onChange={(e) => setFr((f) => ({ ...f, r: e.target.value }))}
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), doReplace())}
              placeholder="Replace with…"
              aria-label="Replace with"
              className="h-6.5 w-52 px-2 rounded bg-panel2 border border-bdr text-[12px] placeholder:text-mute focus:border-accent focus:outline-none"
            />
            <button type="button" className="px-1.5 py-0.5 rounded text-[11px] text-soft hover:text-ink hover:bg-panel3" onClick={doReplace}>
              Replace
            </button>
            <button type="button" className="px-1.5 py-0.5 rounded text-[11px] text-soft hover:text-ink hover:bg-panel3" onClick={doReplaceAll}>
              All
            </button>
          </div>
        )}
      </div>

      <div className="relative flex-1 min-h-0 flex" style={{ background: 'var(--editor-bg, var(--panel2))' }}>
      {/* gutter */}
      <div
        ref={gutterRef}
        hidden={folding.active}
        className="w-11 shrink-0 overflow-hidden text-right select-none border-r border-bdrsoft bg-panel"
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
        {/* highlight layer */}
        {!folding.active && <pre ref={preRef} aria-hidden className="absolute inset-0 overflow-hidden m-0 pointer-events-none text-ink" style={{ ...sharedStyle, color: 'var(--editor-fg, var(--ink))' }}>
          {reading.lineHighlight}
          {folding.guides}
          {errorLine != null && errorLine >= 1 && (
            <div
              className="absolute left-0 right-0 bg-err/10 border-l-2 border-err"
              style={{ top: (errorLine - 1) * LINE_H + 10, height: LINE_H }}
            />
          )}
          <code className="relative">
            {windowed ? (
              <>
                {windowed.head}
                {renderTokens(windowed.mid, windowed.head.length)}
                {windowed.tail}
              </>
            ) : (
              renderTokens(tokens, 0)
            )}
            {"\n"}
          </code>
        </pre>}
        {/* input layer */}
        <textarea
          ref={taRef}
          value={value}
          readOnly={readOnly}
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
          onSelect={e => {
            reading.syncCaret(e.currentTarget);
            undoHistory.syncSelection();
            syncActiveFromCaret(reading.toSourceOffset(e.currentTarget.selectionStart));
          }}
          onScroll={() => { syncScroll(); completion.close(); }}
          wrap="off"
          spellCheck={false}
          aria-label={ariaLabel ?? "Code editor"}
          title={[!readOnly && `Code suggestions: Ctrl+Space. ${CODE_INDENT_HINT}`, objectDdlHint].filter(Boolean).join(" ")}
          className="absolute inset-0 w-full h-full resize-none bg-transparent text-transparent caret-[var(--accent)] outline-none overflow-y-auto overflow-x-hidden"
          style={sharedStyle}
        />
        {completion.popup}
        </div>
      {folding.active && folding.initialFolds && <FoldedSqlEditor key={storageKey} value={value} readOnly={readOnly} ariaLabel={(ariaLabel ?? "Code editor") + " (folded)"}
        initialFolds={folding.initialFolds} entry={folding.entry} focusOnMount={folding.focusOnMount}
        onUnmount={folding.rememberViewport}
        onFoldChange={folding.remember} control={foldedEditor}
        classes={CLS} fontSize={editor.fontSize} lineHeight={LINE_H} paintMarks={paintFoldedMarks}
        errorLine={errorLine} lineIssues={editor.lineIssues}
        onEdit={(next, previous, selection) => {
          undoHistory.syncRange(previous.from, previous.to);
          undoHistory.recordChange(next, { discrete: true, selectionStart: selection.from, selectionEnd: selection.to });
        }}
        onSelection={({ anchor, head, sourceStart }) => {
          const ta = taRef.current;
          if (ta) ta.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), head < anchor ? "backward" : "forward");
          reading.syncCaret();
          undoHistory.syncRange(Math.min(anchor, head), Math.max(anchor, head));
          syncActiveFromCaret(sourceStart);
        }}
        onObjectPointer={objectDdl.pointer}
        onUnfoldLast={folding.resume}
        onKeyDown={event => { if (!undoHistory.onKeyDown(event)) handleEditorShortcut(event); }} />}
      </div>
      {!folding.active && <HorizontalScrollbar target={taRef} contentKey={value} />}
      {editor.problems}
      {objectDdl.menu}
    </div>
  );
});

export default CodeEditor;
