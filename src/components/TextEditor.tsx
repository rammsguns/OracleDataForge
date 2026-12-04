import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AlignLeft, Braces, Columns3, Redo2, Save, Search, Undo2 } from "lucide-react";
import { Compartment, countColumn, EditorSelection, EditorState, type Text } from "@codemirror/state";
import {
  crosshairCursor, drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers,
  rectangularSelection, ViewPlugin, type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, redo, undo } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, foldGutter, foldKeymap, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, searchKeymap, searchPanelOpen } from "@codemirror/search";
import { json } from "@codemirror/lang-json";
import { tags } from "@lezer/highlight";
import { useStudio } from "../state/store";
import type { Tab } from "../types";
import { attachSearchHistory } from "../utils/searchHistory";
import { download } from "../utils/sql";
import { alignTextOn, formatJsonText } from "../utils/textDocument";
import { Btn } from "./ui";

const theme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--panel2)",
    color: "var(--ink)",
    fontSize: "calc(13px * var(--app-font-scale, 1))",
  },
  ".cm-scroller": { fontFamily: "var(--font-mono)" },
  ".cm-content": { caretColor: "var(--ink)" },
  ".cm-cursor": { borderLeftColor: "var(--ink)" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--ink-mute)", borderColor: "var(--border)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--panel3)", color: "var(--ink)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 8%, transparent)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--accent) 36%, transparent)",
  },
  ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--ink)", borderColor: "var(--border)" },
  ".cm-textfield, .cm-button": {
    background: "var(--panel2)",
    borderColor: "var(--border)",
    color: "var(--ink)",
  },
  ".cm-foldPlaceholder": { background: "var(--panel)", borderColor: "var(--border)", color: "var(--ink)" },
  "&.cm-focused": { outline: "none" },
});

const jsonExtensions = [json(), foldGutter(), bracketMatching()];
const jsonHighlight = HighlightStyle.define([
  { tag: tags.propertyName, color: "var(--syn-kw)" },
  { tag: tags.string, color: "var(--syn-str)" },
  { tag: tags.number, color: "var(--syn-num)" },
  { tag: [tags.bool, tags.null], color: "var(--syn-fn)" },
]);
const columnExtension = (enabled: boolean) => rectangularSelection({
  eventFilter: event => event.button === 0 && (enabled || event.altKey),
});

// Use the existing CodeMirror search panel and attach history when its Find field receives focus.
const findHistory = ViewPlugin.fromClass(class {
  private input?: HTMLInputElement;
  private detach?: () => void;

  constructor(private readonly view: EditorView) {
    view.dom.addEventListener("focusin", this.onFocus);
  }

  private onFocus = (event: FocusEvent) => {
    const input = event.target as HTMLInputElement;
    if (!input.matches(".cm-search input[main-field]") || input === this.input) return;
    this.detach?.();
    this.input = input;
    this.detach = attachSearchHistory(input, "text-editor-find");
  };

  update(update: ViewUpdate) {
    if (this.input && !searchPanelOpen(update.state)) {
      this.detach?.();
      this.detach = undefined;
      this.input = undefined;
    }
  }

  destroy() {
    this.view.dom.removeEventListener("focusin", this.onFocus);
    this.detach?.();
  }
});

export default function TextEditor({ tab, active }: { tab: Tab; active: boolean }) {
  const { setTabDirty, toast } = useStudio();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [language] = useState(() => new Compartment());
  const [rectangle] = useState(() => new Compartment());
  const [isJson, setIsJson] = useState(() => /\.json$/i.test(tab.title));
  const [columnMode, setColumnMode] = useState(false);
  const [separator, setSeparator] = useState("=");
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const source = tab.payload ?? "";
  const saved = useRef<Text | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const state = EditorState.create({
      doc: source,
      extensions: [
        lineNumbers(), highlightActiveLine(), drawSelection(), history(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(4),
        EditorView.contentAttributes.of({
          "aria-label": "Text document",
          "aria-describedby": "text-editor-column-help-" + tab.id,
          spellcheck: "false",
        }),
        syntaxHighlighting(jsonHighlight),
        crosshairCursor(),
        rectangle.of(columnExtension(false)),
        language.of(/\.json$/i.test(tab.title) ? jsonExtensions : []),
        keymap.of([...searchKeymap, ...historyKeymap, ...foldKeymap, ...defaultKeymap]),
        theme, findHistory,
        EditorView.updateListener.of(update => {
          if (!update.docChanged) return;
          if (saved.current) setTabDirty(tab.id, !update.state.doc.eq(saved.current));
          setNotice(undefined);
        }),
      ],
    });
    saved.current = state.doc;
    const view = new EditorView({ state, parent: host.current });
    editor.current = view;
    return () => {
      view.destroy();
      editor.current = null;
    };
  }, [source, tab.id, tab.title, language, rectangle, setTabDirty]);

  useEffect(() => {
    if (active) {
      editor.current?.requestMeasure();
      editor.current?.focus();
    }
  }, [active]);

  const setJsonMode = (enabled: boolean) => {
    setIsJson(enabled);
    editor.current?.dispatch({ effects: language.reconfigure(enabled ? jsonExtensions : []) });
  };

  const format = (pretty: boolean) => {
    const view = editor.current;
    if (!view) return;
    const current = view.state.doc.toString();
    try {
      const formatted = formatJsonText(current, pretty);
      view.dispatch({
        changes: formatted !== current ? { from: 0, to: view.state.doc.length, insert: formatted } : undefined,
        effects: language.reconfigure(jsonExtensions),
        userEvent: "input.format",
      });
      setIsJson(true);
      setNotice({ text: pretty ? "JSON formatted" : "JSON minified" });
      view.focus();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "Invalid JSON", error: true });
    }
  };

  const align = () => {
    const view = editor.current;
    if (!view || !separator) return;
    const { doc, selection, tabSize } = view.state;
    const start = selection.ranges[0].from;
    const end = selection.ranges[selection.ranges.length - 1].to;
    const hasSelection = selection.ranges.length > 1 || !selection.main.empty;
    const from = hasSelection ? doc.lineAt(start).from : 0;
    const lastLine = doc.lineAt(end);
    const endsAtNextLine = start < end && end === lastLine.from && selection.ranges.length === 1;
    const to = hasSelection ? (endsAtNextLine ? end - 1 : lastLine.to) : doc.length;
    const current = doc.sliceString(from, to);
    const aligned = alignTextOn(current, separator, prefix => countColumn(prefix, tabSize));
    if (aligned !== current) {
      view.dispatch({
        changes: { from, to, insert: aligned },
        selection: EditorSelection.single(from, from + aligned.length),
        userEvent: "input.format",
      });
    }
    setNotice({ text: aligned === current ? "No alignment changes" : "Text aligned" });
    view.focus();
  };

  const save = () => {
    const view = editor.current;
    if (!view) return;
    const name = tab.payload === undefined ? tab.title + (isJson ? ".json" : ".txt") : tab.title;
    const lineBreak = source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
    download(name, view.state.doc.sliceString(0, view.state.doc.length, lineBreak), isJson ? "application/json;charset=utf-8" : "text/plain;charset=utf-8");
    saved.current = view.state.doc;
    setTabDirty(tab.id, false);
    toast("success", "Downloaded " + name);
  };

  const saveActiveDocument = useEffectEvent(save);
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveActiveDocument();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  return <div className="flex h-full min-h-0 flex-col bg-panel">
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-bdr p-2">
      <Btn aria-label="Save text file" title="Download a copy (Ctrl+S)" onClick={save}><Save size={14} /> Save</Btn>
      <Btn variant="toolbar" title="Undo" onClick={() => { if (editor.current) undo(editor.current); }}><Undo2 size={14} /></Btn>
      <Btn variant="toolbar" title="Redo" onClick={() => { if (editor.current) redo(editor.current); }}><Redo2 size={14} /></Btn>
      <Btn aria-label="Find and replace" title="Find and replace (Ctrl+F)" onClick={() => { if (editor.current) openSearchPanel(editor.current); }}><Search size={14} /> Find</Btn>
      <span aria-hidden="true" className="mx-1 h-4 border-l border-bdr" />
      <label className="flex items-center gap-1.5 text-xs text-mute">
        Syntax
        <select value={isJson ? "json" : "text"} onChange={event => setJsonMode(event.target.value === "json")} className="rounded border border-bdr bg-panel2 px-1.5 py-1 text-ink">
          <option value="text">Plain text</option>
          <option value="json">JSON</option>
        </select>
      </label>
      <Btn onClick={() => format(true)}><Braces size={14} /> Pretty JSON</Btn>
      <Btn onClick={() => format(false)}>Minify JSON</Btn>
      <span aria-hidden="true" className="mx-1 h-4 border-l border-bdr" />
      <label className="flex items-center gap-1.5 text-xs text-mute">
        Separator
        <input value={separator} onChange={event => setSeparator(event.target.value)} className="w-14 rounded border border-bdr bg-panel2 px-1.5 py-1 font-mono text-ink" />
      </label>
      <Btn aria-label="Align text" disabled={!separator} title="Align the first separator on each selected line or the whole document" onClick={align}><AlignLeft size={14} /> Align</Btn>
      <button type="button" className={"inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium hover:bg-panel3 " + (columnMode ? "bg-accentdim text-accenthi" : "text-soft")} aria-pressed={columnMode} title="Drag to select columns. Alt+drag also works." onClick={() => {
        const enabled = !columnMode;
        setColumnMode(enabled);
        editor.current?.dispatch({ effects: rectangle.reconfigure(columnExtension(enabled)) });
        editor.current?.focus();
      }}><Columns3 size={14} /> Column selection</button>
    </div>
    <div ref={host} className={"min-h-0 flex-1 overflow-hidden" + (columnMode ? " [&_.cm-content]:cursor-crosshair" : "")} />
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 border-t border-bdr px-2.5 py-1 text-xs text-mute">
      <span id={"text-editor-column-help-" + tab.id}>{columnMode ? "Drag to select a rectangle · Toggle Column selection to exit" : "Alt+drag to select a rectangle"}</span>
      <span role="status" className={notice?.error ? "text-err" : "text-soft"}>{notice?.text}</span>
    </div>
  </div>;
}
