import { countColumn } from "@codemirror/state";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { UndoChangeMeta } from "./useEditorUndo";

export const CODE_INDENT_WIDTH = 2;
export const CODE_INDENT = " ".repeat(CODE_INDENT_WIDTH);
export const CODE_INDENT_HINT = "Tab to indent, Shift+Tab to outdent, Escape then Tab to move focus";

/** Preserve the current indentation and indent once more after a PL/SQL block opener. */
export function plsqlNewline(line: string) {
  const indent = line.match(/^\s*/)?.[0] ?? "";
  const opensBlock = /\b(then|loop|begin|declare|is|as|else)\s*$/i.test(line);
  return "\n" + indent + (opensBlock ? CODE_INDENT : "");
}

function changeIndent(value: string, start: number, end: number, outdent: boolean) {
  const firstLine = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  if (!outdent && start === end) {
    const column = countColumn(value.slice(firstLine, start), CODE_INDENT_WIDTH);
    const spaces = " ".repeat(CODE_INDENT_WIDTH - column % CODE_INDENT_WIDTH);
    const caret = start + spaces.length;
    return { value: value.slice(0, start) + spaces + value.slice(end), start: caret, end: caret };
  }

  // A selection ending at the start of a line leaves that line alone.
  const newline = value.indexOf("\n", end === start ? end : end - 1);
  const lastLineEnd = newline < 0 ? value.length : newline;
  let lineStart = firstLine;
  let nextStart = start;
  let nextEnd = end;
  const replacement = value.slice(firstLine, lastLineEnd).split("\n").map(line => {
    const leading = outdent ? line.match(/^ *\t?/)?.[0] ?? "" : "";
    const remove = Math.min(CODE_INDENT_WIDTH, leading.length);
    const insert = outdent ? "" : CODE_INDENT;
    if (lineStart === firstLine && start > firstLine) {
      nextStart += insert.length - Math.min(remove, start - firstLine);
    }
    nextEnd += insert.length - Math.min(remove, end - lineStart);
    lineStart += line.length + 1;
    return insert + line.slice(remove);
  }).join("\n");
  return { value: value.slice(0, firstLine) + replacement + value.slice(lastLineEnd), start: nextStart, end: nextEnd };
}

export function useEditorIndentation(value: string, onChange: (value: string, meta: UndoChangeMeta) => void) {
  const pending = useRef<{
    textarea: HTMLTextAreaElement;
    direction: HTMLTextAreaElement["selectionDirection"];
    edit: ReturnType<typeof changeIndent>;
  } | null>(null);
  const moveFocus = useRef(false);

  useLayoutEffect(() => {
    const selection = pending.current;
    pending.current = null;
    if (selection?.edit.value === value) {
      const { textarea, direction, edit } = selection;
      textarea.setSelectionRange(edit.start, edit.end, direction);
    }
  }, [value]);

  const onBlur = () => { moveFocus.current = false; };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key === "Escape" && !moveFocus.current) {
      moveFocus.current = true;
      event.stopPropagation();
      return true;
    }
    const allowFocus = moveFocus.current;
    moveFocus.current = false;
    if (event.key !== "Tab" || allowFocus) return false;

    event.preventDefault();
    const textarea = event.currentTarget;
    const edit = changeIndent(textarea.value, textarea.selectionStart, textarea.selectionEnd, event.shiftKey);
    if (edit.value !== textarea.value) {
      pending.current = { textarea, direction: textarea.selectionDirection, edit };
      onChange(edit.value, { discrete: true, selectionStart: edit.start, selectionEnd: edit.end });
    }
    return true;
  };

  return { onKeyDown, onBlur };
}
