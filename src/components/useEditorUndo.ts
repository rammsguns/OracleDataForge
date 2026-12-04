import { useRef, type KeyboardEvent, type RefObject } from "react";

export interface UndoChangeMeta {
  discrete?: boolean;
  selectionStart?: number;
  selectionEnd?: number;
}

interface UndoSnapshot {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

interface UndoBucket {
  entries: UndoSnapshot[];
  index: number;
  lastPushAt: number;
  lastKind: "typing" | "discrete";
}

const MAX_ENTRIES = 200;
const COALESCE_MS = 500;
const buckets = new Map<string, UndoBucket>();

function createBucket(value: string): UndoBucket {
  return {
    entries: [{ value, selectionStart: 0, selectionEnd: 0 }],
    index: 0,
    lastPushAt: 0,
    lastKind: "discrete",
  };
}

function pushSnapshot(bucket: UndoBucket, snap: UndoSnapshot, kind: "typing" | "discrete", now: number) {
  const next = bucket.entries.slice(0, bucket.index + 1);
  next.push(snap);
  if (next.length > MAX_ENTRIES) next.shift();
  bucket.entries = next;
  bucket.index = next.length - 1;
  bucket.lastPushAt = now;
  bucket.lastKind = kind;
}

export function clearUndoHistory(prefix: string): void {
  for (const key of [...buckets.keys()]) {
    if (key === prefix || key.startsWith(`${prefix}:`)) buckets.delete(key);
  }
}

export function clearUndoHistoryForObject(object: string): void {
  for (const key of [...buckets.keys()]) {
    const base = key.split(":")[0];
    if (base.endsWith(`.${object}`)) buckets.delete(key);
  }
}

export function useEditorUndo({
  value,
  onChange,
  taRef,
  readOnly = false,
  historyKey,
  restoreSelection,
}: {
  value: string;
  onChange: (v: string) => void;
  taRef: RefObject<HTMLTextAreaElement | null>;
  readOnly?: boolean;
  historyKey?: string;
  restoreSelection?: (start: number, end: number) => boolean;
}) {
  const localBucketRef = useRef<UndoBucket | null>(null);
  let bucket: UndoBucket;
  if (historyKey) {
    let existing = buckets.get(historyKey);
    if (!existing) {
      existing = createBucket(value);
      buckets.set(historyKey, existing);
    }
    bucket = existing;
  } else {
    if (!localBucketRef.current) localBucketRef.current = createBucket(value);
    bucket = localBucketRef.current;
  }

  // Sync if `value` changed externally (e.g. Format, Refresh, Load from History).
  if (bucket.entries[bucket.index].value !== value) {
    pushSnapshot(bucket, { value, selectionStart: 0, selectionEnd: 0 }, "discrete", Date.now());
  }

  const recordChange = (nextValue: string, meta?: UndoChangeMeta) => {
    if (readOnly) return;
    const cur = bucket.entries[bucket.index];
    if (nextValue === cur.value) {
      onChange(nextValue);
      return;
    }
    const ta = taRef.current;
    const selectionStart = meta?.selectionStart ?? ta?.selectionStart ?? nextValue.length;
    const selectionEnd = meta?.selectionEnd ?? meta?.selectionStart ?? ta?.selectionEnd ?? nextValue.length;
    const now = Date.now();
    const delta = nextValue.length - cur.value.length;
    const lineCountChanged = nextValue.split("\n").length !== cur.value.split("\n").length;
    const canCoalesce =
      !meta?.discrete &&
      bucket.index > 0 &&
      bucket.lastKind === "typing" &&
      now - bucket.lastPushAt < COALESCE_MS &&
      Math.abs(delta) <= 2 &&
      !lineCountChanged;

    if (canCoalesce) {
      bucket.entries[bucket.index] = { value: nextValue, selectionStart, selectionEnd };
      bucket.lastPushAt = now;
    } else {
      pushSnapshot(
        bucket,
        { value: nextValue, selectionStart, selectionEnd },
        meta?.discrete ? "discrete" : "typing",
        now
      );
    }
    onChange(nextValue);
  };

  const syncRange = (start: number, end: number) => {
    const current = bucket.entries[bucket.index];
    current.selectionStart = start;
    current.selectionEnd = end;
  };

  const syncSelection = () => {
    const ta = taRef.current;
    const cur = bucket.entries[bucket.index];
    if (ta && cur && cur.value === ta.value) {
      syncRange(ta.selectionStart, ta.selectionEnd);
    }
  };

  const applySnapshot = (snap: UndoSnapshot) => {
    const { value, selectionStart, selectionEnd } = snap;
    bucket.lastKind = "discrete";
    onChange(value);
    requestAnimationFrame(() => {
      if (restoreSelection?.(selectionStart, selectionEnd)) return;
      const ta = taRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(selectionStart, selectionEnd);
      }
    });
  };

  const undo = () => {
    if (readOnly || bucket.index <= 0) return;
    bucket.index -= 1;
    applySnapshot(bucket.entries[bucket.index]);
  };

  const redo = () => {
    if (readOnly || bucket.index >= bucket.entries.length - 1) return;
    bucket.index += 1;
    applySnapshot(bucket.entries[bucket.index]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>): boolean => {
    if (readOnly || !(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const k = e.key.toLowerCase();
    if (k === "z" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      undo();
      return true;
    }
    if ((k === "z" && e.shiftKey) || (k === "y" && !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      redo();
      return true;
    }
    return false;
  };

  return { recordChange, syncSelection, syncRange, undo, redo, onKeyDown };
}
