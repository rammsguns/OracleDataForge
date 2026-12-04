import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { useStudio } from "../state/store";
import { useTabActive } from "../state/tabActivity";
import { api } from "../utils/api";
import { localRoutineOffset, objectReferenceAt, type ObjectReference } from "../utils/objectReference";
import { ownedObjectPayload } from "../utils/ownedObject";
import { ContextMenu } from "./ui";

export type OpenObjectDdl = (reference: ObjectReference, action?: "ddl" | "routine" | "prefer-routine") => void;
export const objectDdlHint = "Ctrl-click (⌘-click on Mac) or right-click an object or routine name to open its source.";

export function useOpenObjectDdl(connectionId?: string, scopeOwner?: string, transactionId?: string, sourcePackage?: { name: string; owner?: string; payload?: string }): OpenObjectDdl | undefined {
  const { accessRole, openTab, toast } = useStudio();
  const active = useTabActive();
  const lookup = useRef(0);
  const context = useRef({ connectionId, scopeOwner, transactionId, active });
  context.current = { connectionId, scopeOwner, transactionId, active };
  useEffect(() => () => { lookup.current++; }, []);
  if (!connectionId || accessRole === "Analyst") return;

  return async ({ parts, text }, action = "ddl") => {
    const request = ++lookup.current;
    const current = () => lookup.current === request && context.current.active &&
      context.current.connectionId === connectionId && context.current.scopeOwner === scopeOwner &&
      context.current.transactionId === transactionId;
    try {
      let object = action === "ddl" ? null : await api.resolveObject(connectionId, parts, sourcePackage?.owner ?? scopeOwner, transactionId, { scopePackage: sourcePackage?.name });
      if (!current()) return;
      if (!object && action !== "routine") object = await api.resolveObject(connectionId, parts, scopeOwner, transactionId);
      if (!current()) return;
      if (!object) {
        toast("warning", `No visible Oracle ${action === "routine" ? "routine" : "object"} matches ${text}.`);
        return;
      }
      const { owner, name, type, member } = object;
      const samePackage = member && sourcePackage?.name === name && sourcePackage.owner === owner;
      const payload = samePackage && sourcePackage?.payload ? sourcePackage.payload : ownedObjectPayload({ connId: connectionId, owner, name, type });
      openTab("object", `${owner}.${name} (${type})`, payload, member ? { member } : undefined);
    } catch (error) {
      if (current()) toast("error", (error as Error).message);
    }
  };
}

function textareaOffset(event: ReactMouseEvent<HTMLTextAreaElement>, overlay: HTMLPreElement | null, toSourceOffset: (offset: number) => number) {
  const input = event.currentTarget;
  const { clientX: x, clientY: y } = event;
  if (!x && !y) return toSourceOffset(input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd);
  const doc = input.ownerDocument;
  const code = overlay?.querySelector("code");
  if (!overlay || !code) return;

  // The highlight mirror has the same text and scroll position as the textarea.
  // Hit-test its text so right-click works without moving or relying on the caret.
  const inputEvents = input.style.pointerEvents;
  const overlayEvents = overlay.style.pointerEvents;
  input.style.pointerEvents = "none";
  overlay.style.pointerEvents = "auto";
  try {
    const caret = doc.caretPositionFromPoint?.(x, y);
    const webkitCaret = caret ? null : doc.caretRangeFromPoint?.(x, y);
    const node = caret?.offsetNode ?? webkitCaret?.startContainer;
    const offset = caret?.offset ?? webkitCaret?.startOffset;
    if (node?.nodeType !== Node.TEXT_NODE || offset === undefined || !code.contains(node)) return;
    const range = doc.createRange();
    range.setStart(node, Math.max(0, offset - 1));
    range.setEnd(node, Math.min(node.textContent?.length ?? 0, offset + 1));
    if (!Array.from(range.getClientRects()).some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)) return;
    range.selectNodeContents(code);
    range.setEnd(node, offset);
    return range.toString().length;
  } finally {
    input.style.pointerEvents = inputEvents;
    overlay.style.pointerEvents = overlayEvents;
  }
}

export function useEditorObjectDdl(value: string, onOpen: OpenObjectDdl | undefined, worksheet: boolean, jumpTo: (offset: number) => void) {
  const [menu, setMenu] = useState<{ x: number; y: number; reference: ObjectReference; source: string; local?: number }>();
  const handlePointer = (event: MouseEvent, offset: number) => {
    if (event.type !== "contextmenu" && !(event.ctrlKey || event.metaKey)) return false;
    const reference = objectReferenceAt(value, offset, worksheet);
    if (!reference) return false;
    const local = reference.routine ? localRoutineOffset(value, reference, worksheet) : undefined;
    if (!onOpen && local === undefined) return false;
    event.preventDefault();
    if (event.type === "contextmenu") {
      setMenu({ x: event.clientX, y: event.clientY, reference, source: value, local });
    } else {
      setMenu(undefined);
      if (local !== undefined) jumpTo(local);
      else if (reference.routine) onOpen?.(reference, "prefer-routine");
      else onOpen?.(reference);
    }
    return true;
  };

  return {
    pointer: handlePointer,
    textarea: (event: ReactMouseEvent<HTMLTextAreaElement>, overlay: HTMLPreElement | null, toSourceOffset: (offset: number) => number) => {
      if (event.type !== "contextmenu" && !(event.ctrlKey || event.metaKey)) return;
      const offset = textareaOffset(event, overlay, toSourceOffset);
      if (offset !== undefined && handlePointer(event.nativeEvent, offset)) event.stopPropagation();
    },
    menu: menu?.source === value && createPortal(
      <ContextMenu x={menu.x} y={menu.y}
        items={[
          ...(menu.reference.routine && (onOpen || menu.local !== undefined) ? [{ label: "Open Routine Source", action: () => {
            if (menu.local !== undefined) jumpTo(menu.local);
            else onOpen?.(menu.reference, "routine");
          } }] : []),
          ...(onOpen ? [{ label: "Open DDL", action: () => onOpen(menu.reference, "ddl") }] : []),
        ]}
        onClose={() => setMenu(undefined)} />,
      document.body,
    ),
  };
}
