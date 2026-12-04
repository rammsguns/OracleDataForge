import { Annotation, Compartment, EditorSelection, EditorState, Facet, countColumn, type ChangeSet } from "@codemirror/state";
import { defaultKeymap, indentMore, indentLess, temporarilySetTabFocusMode } from "@codemirror/commands";
import { codeFolding, foldEffect, foldGutter, foldedRanges, foldKeymap, foldService, indentUnit } from "@codemirror/language";
import { Decoration, EditorView, ViewPlugin, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEventHandler, type RefObject } from "react";
import { tokenize } from "../utils/sql";
import { sqlFoldRanges, sqlSourceLines, type SqlFoldRange } from "../utils/sqlFolding";
import { sqlTextOffsets } from "../utils/sqlReading";
import type { FoldSpan } from "../utils/sqlFoldPreferences";
import { CODE_INDENT, CODE_INDENT_WIDTH } from "./useEditorIndentation";

export interface FoldedSqlControl {
  select: (start: number, end: number, focus?: boolean) => boolean;
  restore: (start: number, end: number) => boolean;
  focus: () => void;
}

interface Selection {
  anchor: number;
  head: number;
  sourceStart: number;
  sourceEnd: number;
}

interface Props {
  value: string;
  worksheet?: boolean;
  readOnly?: boolean;
  ariaLabel: string;
  initialFolds: FoldSpan[];
  focusOnMount: boolean;
  onFoldChange: (source: string, spans: FoldSpan[], updateFile: boolean) => void;
  entry: { top: number; left: number; anchor: number; head: number };
  control: RefObject<FoldedSqlControl | null>;
  classes: Record<string, string>;
  fontSize: number;
  lineHeight: number;
  paintMarks: FoldedSqlPaint;
  onEdit: (value: string, previous: { from: number; to: number }, selection: { from: number; to: number }) => void;
  onSelection: (selection: Selection) => void;
  onUnfoldLast: () => void;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}

function foldSpan(state: EditorState, range: SqlFoldRange) {
  const closing = state.doc.line(range.lastLine + 1);
  const from = range.start;
  // Leave the final newline in place so the closing line is visible at its source line number.
  const to = closing.from - 1;
  return from < to ? { from, to } : null;
}

function applyEdits(source: string, changes: ChangeSet) {
  const offsets = sqlTextOffsets(source);
  const newline = source.match(/\r\n?|\n/)?.[0] ?? "\n";
  const parts: string[] = [];
  let last = 0;
  changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
    parts.push(source.slice(last, offsets.toSourceOffset(from)), inserted.toString().replaceAll("\n", newline));
    last = offsets.toSourceOffset(to);
  });
  parts.push(source.slice(last));
  return parts.join("");
}

function changedSpan(before: string, after: string) {
  let start = 0;
  let previousEnd = before.length;
  let nextEnd = after.length;
  while (start < previousEnd && start < nextEnd && before[start] === after[start]) start++;
  while (previousEnd > start && nextEnd > start && before[previousEnd - 1] === after[nextEnd - 1]) {
    previousEnd--;
    nextEnd--;
  }
  return { from: start, to: previousEnd, insert: after.slice(start, nextEnd) };
}

const externalUpdate = Annotation.define<boolean>();

type SourceRange = { start: number; end: number };
export type FoldedSqlPaint = (from: number, to: number, visible: SourceRange[]) =>
  (SourceRange & { attributes: Record<string, string> })[];

const marks = Facet.define<{ source: string; paint: FoldedSqlPaint }>();
const paintVisibleMarks = ViewPlugin.fromClass(class {
  decorations;
  constructor(view: EditorView) {
    this.decorations = this.build(view);
  }
  update(update: import("@codemirror/view").ViewUpdate) {
    if (update.docChanged || update.viewportChanged || update.startState.facet(marks) !== update.state.facet(marks)) {
      this.decorations = this.build(update.view);
    }
  }
  build(view: EditorView) {
    const config = view.state.facet(marks)[0];
    if (!config || config.source.replace(/\r\n?/g, "\n") !== view.state.doc.toString()) return Decoration.none;
    const offsets = sqlTextOffsets(config.source);
    const visible = view.visibleRanges.map(({ from, to }) => ({
      start: offsets.toSourceOffset(from), end: offsets.toSourceOffset(to),
    }));
    const results = config.paint(offsets.toSourceOffset(view.viewport.from), offsets.toSourceOffset(view.viewport.to), visible);
    return Decoration.set(results.flatMap(({ start, end, attributes }) => {
      const from = offsets.toCaretOffset(start);
      const to = offsets.toCaretOffset(end);
      return from < to ? [Decoration.mark({ attributes }).range(from, to)] : [];
    }), true);
  }
}, { decorations: plugin => plugin.decorations });

const protectFolds = EditorState.transactionFilter.of(transaction => {
  if (!transaction.docChanged) return transaction;
  if (transaction.startState.readOnly) return [];
  const folded = foldedRanges(transaction.startState);
  let blocked = false;
  transaction.changes.iterChangedRanges((from, to) => {
    folded.between(from, to, (start, end) => {
      if (from < end && to > start) blocked = true;
    });
  });
  return blocked
    ? { effects: EditorView.announce.of("Expand the folded section before changing hidden code.") }
    : transaction;
});

function foldMarker(open: boolean) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sql-fold-toggle";
  button.textContent = open ? "⌄" : "›";
  button.title = open ? "Collapse code" : "Expand code";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-expanded", String(open));
  return button;
}

const foldConfig = codeFolding({
  preparePlaceholder: (state, range) => state.doc.lineAt(range.to).number - state.doc.lineAt(range.from).number,
  placeholderDOM: (view, unfold, lines: number) => {
    const button = view.dom.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "sql-fold-placeholder";
    button.textContent = lines ? "… " + lines + (lines === 1 ? " line" : " lines") + " …" : "…";
    button.setAttribute("aria-label", "Expand folded code");
    button.onclick = unfold;
    return button;
  },
});

const foldedKeys = keymap.of([
  { key: "Escape", run: temporarilySetTabFocusMode },
  {
    key: "Tab",
    run: view => {
      const { state } = view;
      if (state.readOnly) return false;
      const selection = state.selection.main;
      if (!selection.empty) return indentMore(view);
      const line = state.doc.lineAt(selection.head);
      const column = countColumn(state.sliceDoc(line.from, selection.head), CODE_INDENT_WIDTH);
      const padding = " ".repeat(CODE_INDENT_WIDTH - column % CODE_INDENT_WIDTH);
      view.dispatch(state.replaceSelection(padding), { userEvent: "input.indent", scrollIntoView: true });
      return true;
    },
    shift: indentLess,
  },
  ...foldKeymap,
  ...defaultKeymap.filter(binding => binding.key !== "Mod-Enter"),
]);

const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--editor-bg, var(--panel2))", color: "var(--editor-fg, var(--ink))" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "var(--folded-line-height)" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--accent)" },
  ".cm-line": { padding: "0 12px", position: "relative" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--accent-dim)" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--ink-mute)", borderColor: "var(--border-soft)" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "40px", paddingRight: "4px" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 6px 0 2px" },
  ".sql-fold-toggle": { width: "18px", height: "var(--folded-line-height)", lineHeight: "inherit" },
  "&.cm-focused": { outline: "none" },
});

export default function FoldedSqlEditor(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const raw = useRef(props.value);
  const lastSelection = useRef<{ raw: string; anchor: number; head: number } | null>(null);
  const access = useRef(new Compartment());
  const markConfig = useRef(new Compartment());
  const accessMode = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

  const reportSelection = (view: EditorView) => {
    const { anchor, head, from, to } = view.state.selection.main;
    const source = raw.current;
    const previous = lastSelection.current;
    if (previous?.raw === source && previous.anchor === anchor && previous.head === head) return;
    lastSelection.current = { raw: source, anchor, head };
    const offsets = sqlTextOffsets(source);
    latest.current.onSelection({ anchor, head, sourceStart: offsets.toSourceOffset(from), sourceEnd: offsets.toSourceOffset(to) });
  };

  useLayoutEffect(() => {
    if (!host.current) return;
    const initial = latest.current;
    const foldRanges = new WeakMap<EditorState["doc"], Map<number, SqlFoldRange>>();
    const remember = (current: EditorState, updateFile = true) => {
      const spans: FoldSpan[] = [];
      foldedRanges(current).between(0, current.doc.length, (from, to) => { spans.push({ from, to }); });
      latest.current.onFoldChange(current.doc.toString(), spans, updateFile);
    };
    const state = EditorState.create({
      doc: initial.value,
      extensions: [
        editorTheme,
        EditorView.contentAttributes.of({ "aria-label": initial.ariaLabel, spellcheck: "false" }),
        access.current.of(accessMode(!!initial.readOnly)),
        EditorState.tabSize.of(CODE_INDENT_WIDTH), indentUnit.of(CODE_INDENT),
        lineNumbers(), foldGutter({ markerDOM: foldMarker }), foldConfig,
        foldedKeys, protectFolds, highlightActiveLine(), highlightActiveLineGutter(),
        markConfig.current.of(marks.of({ source: initial.value, paint: initial.paintMarks })), paintVisibleMarks,
        foldService.of((current, lineStart) => {
          let candidates = foldRanges.get(current.doc);
          if (!candidates) {
            candidates = sqlFoldRanges(current.doc.toString(), !!initial.worksheet);
            foldRanges.set(current.doc, candidates);
          }
          const range = candidates.get(current.doc.lineAt(lineStart).number - 1);
          return range ? foldSpan(current, range) : null;
        }),
        EditorView.decorations.compute(["doc"], current => {
          const source = current.doc.toString();
          const markers = [];
          let position = 0;
          for (const token of tokenize(source)) {
            const end = position + token.text.length;
            const cls = initial.classes[token.cls];
            if (cls && end > position) markers.push(Decoration.mark({ class: cls }).range(position, end));
            position = end;
          }
          for (const line of sqlSourceLines(source, CODE_INDENT_WIDTH)) {
            if (line.indent) markers.push(Decoration.line({ attributes: {
              "data-sql-indent-guide": "",
              style: "--sql-indent-guide-width:" + line.indent + "ch",
            } }).range(line.start));
          }
          return Decoration.set(markers, true);
        }),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(externalUpdate))) {
            raw.current = applyEdits(raw.current, update.changes);
            latest.current.onEdit(raw.current, update.startState.selection.main, update.state.selection.main);
          } else if (update.selectionSet && raw.current === latest.current.value) {
            reportSelection(update.view);
          }
          const previousFolds = foldedRanges(update.startState);
          const nextFolds = foldedRanges(update.state);
          if (update.docChanged || previousFolds !== nextFolds) remember(update.state);
          if (previousFolds.size && !nextFolds.size && !update.docChanged) {
            latest.current.onUnfoldLast();
          }
        }),
      ],
    });
    const folds = initial.initialFolds.filter(span => span.from >= 0 && span.from < span.to && span.to <= state.doc.length);
    if (!folds.length) {
      initial.onUnfoldLast();
      return;
    }
    const visible = (position: number) => {
      const clamped = Math.min(position, state.doc.length);
      // Nested folds may also be restored. Move an initial caret out to the
      // outermost fold so CodeMirror doesn't unfold any of them on selection.
      return folds.reduce((head, { from, to }) => clamped > from && clamped < to ? Math.min(head, from) : head, clamped);
    };
    const selection = EditorSelection.single(visible(initial.entry.anchor), visible(initial.entry.head));
    const view = new EditorView({
      state: state.update({ effects: folds.map(span => foldEffect.of(span)), selection }).state,
      parent: host.current,
    });
    editor.current = view;
    const setSelection = (start: number, end: number, focus = true) => {
      if (focus) view.focus();
      view.dispatch({
        selection: EditorSelection.single(Math.min(start, view.state.doc.length), Math.min(end, view.state.doc.length)),
        scrollIntoView: true,
      });
      return true;
    };
    initial.control.current = {
      select: (start, end, focus) => {
        const mapping = sqlTextOffsets(raw.current);
        return setSelection(mapping.toCaretOffset(start), mapping.toCaretOffset(end), focus);
      },
      restore: setSelection,
      focus: () => view.focus(),
    };
    view.scrollDOM.scrollTop = initial.entry.top;
    view.scrollDOM.scrollLeft = initial.entry.left;
    if (initial.focusOnMount) view.focus();
    remember(view.state, false);
    reportSelection(view);
    return () => {
      initial.control.current = null;
      editor.current = null;
      view.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (raw.current !== props.value) {
      const before = view.state.doc.toString();
      const after = props.value.replace(/\r\n?/g, "\n");
      raw.current = props.value;
      if (before !== after) view.dispatch({
        changes: changedSpan(before, after), annotations: externalUpdate.of(true), filter: false,
      });
    }
    view.dispatch({ effects: markConfig.current.reconfigure(marks.of({ source: props.value, paint: props.paintMarks })) });
    reportSelection(view);
  }, [props.value, props.paintMarks]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (view && view.state.readOnly !== !!props.readOnly) {
      view.dispatch({ effects: access.current.reconfigure(accessMode(!!props.readOnly)) });
    }
  }, [props.readOnly]);

  return <div ref={host} role="region" aria-label="Folded code" className="absolute inset-0"
    style={{ fontSize: props.fontSize, "--folded-line-height": props.lineHeight + "px" } as CSSProperties}
    onKeyDown={props.onKeyDown} />;
}
