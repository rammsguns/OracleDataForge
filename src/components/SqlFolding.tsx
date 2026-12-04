import { ChevronDown, ChevronRight } from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from "react";
import { sqlFoldRanges, sqlSourceLines, type SqlFoldRange } from "../utils/sqlFolding";
import { readSqlFolds, saveSqlFolds, type FoldSpan } from "../utils/sqlFoldPreferences";
import { sqlTextOffsets } from "../utils/sqlReading";
import { CODE_INDENT_WIDTH } from "./useEditorIndentation";

const TOP = 10;
const LEFT = 12;
const OVERSCAN = 20;

const EditableFold = lazy(() => import("./FoldedSqlEditor"));

export function FoldedSqlEditor(props: ComponentProps<typeof EditableFold>) {
  return <Suspense fallback={<div className="absolute inset-0 p-3 text-mute" role="status">Loading folded editor…</div>}>
    <EditableFold {...props} />
  </Suspense>;
}

export function SqlFoldToggle({ range, collapsed, onToggle }: {
  range: SqlFoldRange;
  collapsed: boolean;
  onToggle: (range: SqlFoldRange) => void;
}) {
  const Icon = collapsed ? ChevronRight : ChevronDown;
  const label = (collapsed ? "Expand " : "Collapse ") + range.label + ", lines " + (range.firstLine + 1) + "–" + (range.lastLine + 1);
  return <button type="button" className="sql-fold-toggle" aria-label={label} aria-expanded={!collapsed}
    title={label} onClick={() => onToggle(range)}><Icon size={13} aria-hidden /></button>;
}

function IndentGuides({ indent, top, height }: {
  indent: number;
  top: number;
  height: number;
}) {
  if (!indent) return null;
  return <span aria-hidden data-sql-indent-guide className="sql-indent-guide"
    style={{ left: LEFT, top, width: indent + "ch", height }} />;
}

export function useSqlFolding({
  source, worksheet, storageKey, fileName, textarea, lineHeight,
}: {
  source: string;
  worksheet?: boolean;
  storageKey?: string;
  fileName?: string;
  textarea: RefObject<HTMLTextAreaElement | null>;
  lineHeight: number;
}) {
  const ranges = useMemo(() => sqlFoldRanges(source, !!worksheet), [source, worksheet]);
  const lines = useMemo(() => sqlSourceLines(source, CODE_INDENT_WIDTH), [source]);
  const [session, setSession] = useState<{ key?: string; spans: FoldSpan[]; focus: boolean }>();
  const current = session && session.key === storageKey ? session : undefined;
  const saved = useMemo(() => current ? undefined : readSqlFolds(storageKey, source, fileName),
    [current, storageKey, source, fileName]);
  const initialFolds = current?.spans ?? saved;
  const active = !!initialFolds?.length;
  useLayoutEffect(() => {
    // Source can arrive asynchronously after an object tab opens. Pin the restored
    // spans once available so editing the loaded source won't remount the editor.
    if (current) return;
    if (saved?.length) setSession({ key: storageKey, spans: saved, focus: false });
    else if (session) setSession(undefined);
  }, [current, saved, session, storageKey]);
  const [guideWindow, setGuideWindow] = useState({ from: 0, to: 60 });
  const manualEntry = useRef({ top: 0, left: 0, anchor: 0, head: 0 });
  const entry = current?.focus ? manualEntry.current : { top: 0, left: 0, anchor: 0, head: 0 };

  const remember = (nextSource: string, spans: FoldSpan[], updateFile = true) =>
    saveSqlFolds(storageKey, nextSource, spans, updateFile ? fileName : undefined);

  const syncGuides = (ta: HTMLTextAreaElement) => {
    const from = Math.max(0, Math.floor((ta.scrollTop - TOP) / (lineHeight * OVERSCAN)) * OVERSCAN);
    const to = from + Math.ceil((ta.clientHeight || 600) / lineHeight) + OVERSCAN * 2;
    setGuideWindow(previous => previous.from === from && previous.to === to ? previous : { from, to });
  };

  const expandAll = () => {
    if (!active) return;
    remember(source, []);
    setSession({ key: storageKey, spans: [], focus: false });
  };

  const resume = () => {
    expandAll();
    const ta = textarea.current;
    if (!ta) return;
    ta.focus();
    const line = ta.value.slice(0, ta.selectionEnd).split("\n").length;
    const top = TOP + (line - 1) * lineHeight;
    if (top < ta.scrollTop || top + lineHeight > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 2);
    }
  };

  const collapse = (range: SqlFoldRange) => {
    const ta = textarea.current;
    if (ta) {
      const forward = ta.selectionDirection !== "backward";
      manualEntry.current = { top: ta.scrollTop, left: ta.scrollLeft,
        anchor: forward ? ta.selectionStart : ta.selectionEnd,
        head: forward ? ta.selectionEnd : ta.selectionStart };
    }
    const { toCaretOffset } = sqlTextOffsets(source);
    const span = { from: toCaretOffset(range.start), to: toCaretOffset(lines[range.lastLine].start) - 1 };
    if (span.from >= span.to) return;
    remember(source, [span]);
    setSession({ key: storageKey, spans: [span], focus: true });
  };

  const guides = lines.slice(guideWindow.from, guideWindow.to).map(({ indent }, index) =>
    <IndentGuides key={guideWindow.from + index} indent={indent} top={TOP + (guideWindow.from + index) * lineHeight} height={lineHeight} />);

  return { active, initialFolds, ranges, entry, focusOnMount: current?.focus ?? false, syncGuides, guides, remember, resume, collapse };
}
