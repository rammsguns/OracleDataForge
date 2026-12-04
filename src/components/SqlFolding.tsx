import { ChevronDown, ChevronRight } from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from "react";
import { sqlFoldRanges, sqlSourceLines, type SqlFoldRange } from "../utils/sqlFolding";
import { readFoldViewport, readSqlFolds, saveFoldViewport, saveSqlFolds, type FoldSpan, type FoldViewport } from "../utils/sqlFoldPreferences";
import { sqlTextOffsets } from "../utils/sqlReading";
import { CODE_INDENT_WIDTH } from "./useEditorIndentation";

const TOP = 10;
const LEFT = 12;
const OVERSCAN = 20;
const INITIAL_VIEWPORT = { top: 0, left: 0, anchor: 0, head: 0 };

interface FoldSession {
  key?: string;
  spans: FoldSpan[];
  focus: boolean;
  entry: FoldViewport;
}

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
  const [session, setSession] = useState<FoldSession>();
  const current = session && session.key === storageKey ? session : undefined;
  const saved = useMemo(() => {
    if (current) return;
    const spans = readSqlFolds(storageKey, source, fileName);
    if (spans?.length) return {
      key: storageKey, spans, focus: false, entry: readFoldViewport(storageKey, source) ?? INITIAL_VIEWPORT,
    };
  }, [current, storageKey, source, fileName]);
  const activeSession = current ?? saved;
  const initialFolds = activeSession?.spans;
  const active = !!initialFolds?.length;
  useLayoutEffect(() => {
    // Source can arrive asynchronously after an object tab opens. Pin the restored
    // spans once available so editing the loaded source won't remount the editor.
    if (current) return;
    if (saved) setSession(saved);
    else if (session) setSession(undefined);
  }, [current, saved, session, storageKey]);
  const [guideWindow, setGuideWindow] = useState({ from: 0, to: 60 });
  const returnFocus = useRef(false);
  const remember = (nextSource: string, spans: FoldSpan[], updateFile = true, viewport?: FoldViewport) =>
    saveSqlFolds(storageKey, nextSource, spans, updateFile ? fileName : undefined, viewport);

  const syncGuides = (ta: HTMLTextAreaElement) => {
    const from = Math.max(0, Math.floor((ta.scrollTop - TOP) / (lineHeight * OVERSCAN)) * OVERSCAN);
    const to = from + Math.ceil((ta.clientHeight || 600) / lineHeight) + OVERSCAN * 2;
    setGuideWindow(previous => previous.from === from && previous.to === to ? previous : { from, to });
  };

  const resume = () => {
    if (!active) return;
    returnFocus.current = true;
    remember(source, []);
    setSession({ key: storageKey, spans: [], focus: false, entry: INITIAL_VIEWPORT });
  };

  useLayoutEffect(() => {
    if (active || !returnFocus.current) return;
    returnFocus.current = false;
    const ta = textarea.current;
    if (!ta) return;
    ta.focus();
    const line = ta.value.slice(0, ta.selectionEnd).split("\n").length;
    const top = TOP + (line - 1) * lineHeight;
    if (top < ta.scrollTop || top + lineHeight > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 2);
    }
  }, [active, lineHeight, textarea]);

  const collapse = (range: SqlFoldRange) => {
    const ta = textarea.current;
    let entry = INITIAL_VIEWPORT;
    if (ta) {
      const forward = ta.selectionDirection !== "backward";
      entry = { top: ta.scrollTop, left: ta.scrollLeft,
        anchor: forward ? ta.selectionStart : ta.selectionEnd,
        head: forward ? ta.selectionEnd : ta.selectionStart };
    }
    const { toCaretOffset } = sqlTextOffsets(source);
    const span = { from: toCaretOffset(range.start), to: toCaretOffset(lines[range.lastLine].start) - 1 };
    if (span.from >= span.to) return;
    remember(source, [span], true, entry);
    setSession({ key: storageKey, spans: [span], focus: true, entry });
  };

  const guides = lines.slice(guideWindow.from, guideWindow.to).map(({ indent }, index) =>
    <IndentGuides key={guideWindow.from + index} indent={indent} top={TOP + (guideWindow.from + index) * lineHeight} height={lineHeight} />);

  return {
    active, initialFolds, ranges, entry: activeSession?.entry ?? INITIAL_VIEWPORT,
    focusOnMount: activeSession?.focus ?? false, syncGuides, guides, remember, resume, collapse,
    rememberViewport: (value: string, viewport: FoldViewport) => saveFoldViewport(storageKey, value, viewport),
  };
}
