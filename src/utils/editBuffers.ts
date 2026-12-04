/** In-progress PL/SQL edits per object, kept while the editor tab is unmounted
 *  (inactive workspace tabs unmount). Keyed by `${connId}.${objectName}`. */
import { clearUndoHistory, clearUndoHistoryForObject } from "../components/useEditorUndo";

export interface EditBuffers {
  spec: string;
  body: string;
  part: "spec" | "body";
  original?: { spec: string; body: string };
  baseline?: { spec: string | null; body: string | null };
}

const buffers = new Map<string, EditBuffers>();

export const editKey = (connId: string, object: string) => `${connId}.${object}`;
export const objectEditIdentity = (name: string, type?: string, owner?: string) =>
  type || owner ? JSON.stringify([owner ?? null, type ?? null, name]) : name;

export function getEdits(key: string): EditBuffers | undefined {
  return buffers.get(key);
}

export function setEdits(key: string, b: EditBuffers): void {
  buffers.set(key, b);
}

/** Called when the user confirms closing a dirty tab — the edits are gone for good. */
export function discardEditsFor(object: string, connId?: string): void {
  if (connId) {
    const key = editKey(connId, object);
    buffers.delete(key);
    clearUndoHistory(key);
    return;
  }
  for (const key of [...buffers.keys()]) {
    if (key.endsWith(`.${object}`)) buffers.delete(key);
  }
  clearUndoHistoryForObject(object);
}
