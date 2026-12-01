import HorizontalScrollbar from "./HorizontalScrollbar";
import { useCodeCompletion } from "./useCodeCompletion";
import { useEditorUndo } from "./useEditorUndo";
import { useEditorTools } from "./EditorTools";
import { useEffect, useMemo, useRef, type CSSProperties } from "react";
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


export default function SqlEditor({
  value,
  onChange,
  errorLine,
  onRun,
  onSelectionChange,
  historyKey,
}: {
  value: string;
  onChange: (v: string) => void;
  errorLine?: number | null;
  onRun?: () => void;
  onSelectionChange?: (start: number, end: number) => void;
  historyKey?: string;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const editor = useEditorTools(value, taRef, errorLine);
  const LINE_H = editor.lineHeight;
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const undoHistory = useEditorUndo({ value, onChange, taRef, historyKey });
  const completion = useCodeCompletion(taRef, value, undoHistory.recordChange);

  const lines = value.split("\n");
  const tokens = useMemo(() => tokenize(value), [value]);
  // a pasted migration script is as big as a dictionary package — same treatment
  const { windowed, syncWindow } = useHighlightWindow(value, tokens, taRef, LINE_H);

  const syncScroll = () => {
    if (!taRef.current) return;
    if (preRef.current) {
      preRef.current.scrollTop = taRef.current.scrollTop;
      preRef.current.scrollLeft = taRef.current.scrollLeft;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = taRef.current.scrollTop;
    syncWindow();
  };

  // Re-mirror after every commit: when the coloured window moves React replaces the
  // highlight layer's children, and the browser can clamp its scrollTop mid-swap,
  // leaving the colours offset from the text. The textarea is the source of truth.
  useEffect(syncScroll);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (undoHistory.onKeyDown(e)) {
      completion.close();
      return;
    }
    if (completion.onKeyDown(e)) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onRun?.();
      return;
    }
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
    <div className="relative h-full min-h-0 min-w-0 w-full flex flex-col bg-panel2 font-mono text-[13px] overflow-hidden" style={editor.style}>
      {editor.toolbar}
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
        {/* highlight layer */}
        <pre ref={preRef} aria-hidden className="absolute inset-0 overflow-hidden m-0 pointer-events-none text-ink" style={{ ...sharedStyle, color: 'var(--editor-fg, var(--ink))' }}>
          {errorLine != null && (
            <div
              className="absolute left-0 right-0 bg-err/10 border-l-2 border-err"
              style={{ top: (errorLine - 1) * LINE_H + 10, height: LINE_H }}
            />
          )}
          <code>
            {windowed ? (
              <>
                {windowed.head}
                {windowed.mid.map((t, i) => (
                  <span key={i} className={CLS[t.cls]}>
                    {t.text}
                  </span>
                ))}
                {windowed.tail}
              </>
            ) : (
              tokens.map((t, i) => (
                <span key={i} className={CLS[t.cls]}>
                  {t.text}
                </span>
              ))
            )}
            {"\n"}
          </code>
        </pre>
        {/* input layer */}
        <textarea
          ref={taRef}
          value={value}
          {...completion.inputProps}
          onKeyDown={onKeyDown}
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
