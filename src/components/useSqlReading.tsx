import { countColumn } from "@codemirror/state";
import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { indexSqlReading } from "../utils/sqlReading";
import { CODE_INDENT_WIDTH } from "./useEditorIndentation";

const EDITOR_PADDING = 10;

export function useSqlReading({
  value, worksheet = false, textarea, overlay, lineHeight, syncScroll, onNavigate, navigateFolded,
}: {
  value: string;
  worksheet?: boolean;
  textarea: RefObject<HTMLTextAreaElement | null>;
  overlay: RefObject<HTMLPreElement | null>;
  lineHeight: number;
  syncScroll: () => void;
  onNavigate: (start: number, end: number) => void;
  navigateFolded?: (start: number, end: number) => boolean;
}) {
  const index = useMemo(() => indexSqlReading(value, worksheet), [value, worksheet]);
  const [caret, setCaret] = useState(0);
  const [reveal, setReveal] = useState<{ value: string; offset: number } | null>(null);
  const syncCaret = (ta = textarea.current) => {
    if (ta) setCaret(ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd);
  };

  useLayoutEffect(() => {
    const ta = textarea.current;
    if (ta) setCaret(ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd);
  }, [value, textarea]);

  useEffect(() => {
    const ta = textarea.current;
    if (!ta || !reveal) return;
    if (reveal.value !== value) {
      setReveal(null);
      return;
    }
    const mark = overlay.current?.querySelector('[data-sql-parenthesis-offset="' + reveal.offset + '"]');
    if (!mark) return;
    setReveal(null);
    syncScroll();
    const editorRect = ta.getBoundingClientRect();
    const markRect = mark.getBoundingClientRect();
    const left = markRect.left - editorRect.left;
    if (left < 12 || markRect.right - editorRect.left > ta.clientWidth - 12) {
      ta.scrollLeft += left - 12;
      syncScroll();
    }
  });

  const offset = Math.min(value.length, index.toSourceOffset(caret));
  const line = index.lineAt(offset);
  const column = countColumn(value.slice(index.lineStarts[line - 1], offset), CODE_INDENT_WIDTH) + 1;
  const active = index.groupAt(offset);
  const group = active?.group;
  const open = group?.start;
  const close = group?.end;

  const navigate = (start: number, end: number, boundary: number) => {
    if (navigateFolded?.(start, end)) return;
    const ta = textarea.current;
    if (!ta) return;
    const from = index.toCaretOffset(start);
    const to = index.toCaretOffset(end);
    ta.focus();
    ta.setSelectionRange(from, to);
    syncCaret(ta);
    onNavigate(start, end);
    setReveal({ value, offset: boundary });
    const top = (index.lineAt(boundary) - 1) * lineHeight + EDITOR_PADDING;
    if (top < ta.scrollTop || top + lineHeight > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 2);
    }
    syncScroll();
  };

  const jump = () => {
    if (open === undefined || close === undefined) return;
    const target = active?.boundary === close ? open : close;
    navigate(target, target, target);
  };

  const selectInside = () => {
    if (open === undefined || close === undefined || close <= open + 1) return;
    navigate(open + 1, close, open);
  };

  const paint = (text: string, from: number): ReactNode => {
    const to = from + text.length;
    if (open === undefined || from > (close ?? open) || to <= open) return text;

    const parts: ReactNode[] = [];
    const append = (start: number, end: number, kind?: "open" | "close" | "inside" | "unmatched") => {
      const a = Math.max(from, start);
      const b = Math.min(to, end);
      if (a >= b) return;
      const piece = text.slice(a - from, b - from);
      parts.push(kind
        ? <span key={a} data-sql-parenthesis={kind} data-sql-parenthesis-offset={kind === "inside" ? undefined : a}>{piece}</span>
        : piece);
    };
    append(from, open);
    append(open, open + 1, close === undefined ? "unmatched" : "open");
    if (close !== undefined) {
      append(open + 1, close, "inside");
      append(close, close + 1, "close");
    }
    append((close ?? open) + 1, to);
    return parts;
  };

  const controls = <>
    <span className="tabular-nums text-mute" aria-label={"Line " + line + ", column " + column}>Ln {line}, Col {column}</span>
    <button type="button" disabled={close === undefined} className="enabled:hover:underline disabled:text-mute"
      title="Jump to the matching parenthesis" onClick={jump}>Jump to match</button>
    <button type="button" disabled={open === undefined || close === undefined || close <= open + 1}
      className="enabled:hover:underline disabled:text-mute" title="Select the code inside the parentheses" onClick={selectInside}>Select inside</button>
  </>;

  const lineHighlight = <div className="sql-editor-current-line absolute left-0 right-0"
    style={{ top: (line - 1) * lineHeight + EDITOR_PADDING, height: lineHeight }} />;

  return { syncCaret, line, paint, controls, lineHighlight, toSourceOffset: index.toSourceOffset, toCaretOffset: index.toCaretOffset };
}
