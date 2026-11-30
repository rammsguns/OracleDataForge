import { AI_TASKS, type AiTask } from './ai';
import type { SessionInfo } from './api';

export interface AiPromptEntry {
  id: string;
  createdAt: string;
  question: string;
  action: AiTask;
  objectName: string;
  viewTitle: string;
}
export interface AiPromptArchive { entries: AiPromptEntry[]; persisted: boolean }
export const AI_PROMPT_HISTORY_EVENT = 'dataforge-ai-prompt-history';
export const AI_PROMPT_LIMIT = 100;
const CHAR_LIMIT = 240000;
const memory = new Map<string, AiPromptArchive>();
interface Pending { added: Map<string, AiPromptEntry>; removed: Set<string>; clear: boolean }
const pending = new Map<string, Pending>();
let sequence = 0;

/** Account separation is a convenience on a trusted browser, not an authorization boundary. */
export function aiPromptHistoryKey(session: SessionInfo | null): string | null {
  if (!session) return null;
  const account = session.email ? `account:${session.email.toLowerCase()}` : `local:${session.role}`;
  return `dataforge-ai-prompts-v1:${account}`;
}

function sanitize(value: unknown): AiPromptEntry[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  let chars = 0;
  return value.filter((item): item is AiPromptEntry => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id.length > 100 || ids.has(item.id) ||
      typeof item.createdAt !== 'string' || item.createdAt.length > 40 || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.question !== 'string' || !item.question.trim() || item.question.length > 12000 ||
      !AI_TASKS.some(task => task.id === item.action) || typeof item.objectName !== 'string' || item.objectName.length > 300 ||
      typeof item.viewTitle !== 'string' || item.viewTitle.length > 200) return false;
    ids.add(item.id);
    chars += item.question.length + item.objectName.length + item.viewTitle.length;
    return ids.size <= AI_PROMPT_LIMIT && chars <= CHAR_LIMIT;
  }).map(({ id, createdAt, question, action, objectName, viewTitle }) => ({ id, createdAt, question, action, objectName, viewTitle }));
}

const entryKey = (key: string, id: string) => `${key}:entry:${encodeURIComponent(id)}`;
function parse(raw: string | null, array = false): AiPromptEntry[] {
  // Malformed data is empty history, not a storage-access failure.
  try { return raw && raw.length <= (array ? 1600000 : 100000) ? sanitize(array ? JSON.parse(raw) : [JSON.parse(raw)]) : []; }
  catch { return []; }
}
function recent(entries: AiPromptEntry[]): AiPromptEntry[] {
  return sanitize([...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)));
}
function readStored(key: string) {
  const prefix = `${key}:entry:`;
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((item): item is string => !!item && item.startsWith(prefix));
  const rows = keys.map(storageKey => {
    const entry = parse(localStorage.getItem(storageKey))[0];
    return { storageKey, entry: entry && storageKey === entryKey(key, entry.id) ? entry : undefined };
  });
  const legacy = parse(localStorage.getItem(key), true);
  return { rows, legacy, entries: [...rows.flatMap(row => row.entry ? [row.entry] : []), ...legacy] };
}
function apply(entries: AiPromptEntry[], change?: Pending): AiPromptEntry[] {
  return recent(change ? [...change.added.values(), ...(change.clear ? [] : entries.filter(entry => !change.removed.has(entry.id) && !change.added.has(entry.id)))] : entries);
}
export function loadAiPrompts(key: string): AiPromptArchive {
  try {
    const result = { entries: apply(readStored(key).entries, pending.get(key)), persisted: !pending.has(key) };
    memory.set(key, result);
    return result;
  } catch { return { entries: apply(memory.get(key)?.entries ?? [], pending.get(key)), persisted: false }; }
}

/** Each immutable prompt has its own key: concurrent additions cannot replace another tab's array. */
function changeAiPrompts(key: string, update: (change: Pending) => void): AiPromptArchive {
  const previous = loadAiPrompts(key);
  const change = pending.get(key) ?? { added: new Map<string, AiPromptEntry>(), removed: new Set<string>(), clear: false };
  update(change);
  pending.set(key, change);
  let result: AiPromptArchive = { entries: apply(previous.entries, change), persisted: false };
  const retained = new Set(result.entries.map(entry => entry.id));
  for (const id of change.added.keys()) if (!retained.has(id)) change.added.delete(id);
  try {
    const current = readStored(key);
    if (change.clear) for (const row of current.rows) localStorage.removeItem(row.storageKey);
    else {
      // Preserve earlier single-record history when upgrading to per-prompt records.
      for (const entry of current.legacy) if (!change.removed.has(entry.id) && !localStorage.getItem(entryKey(key, entry.id))) localStorage.setItem(entryKey(key, entry.id), JSON.stringify(entry));
    }
    for (const id of change.removed) localStorage.removeItem(entryKey(key, id));
    for (const entry of change.added.values()) localStorage.setItem(entryKey(key, entry.id), JSON.stringify(entry));
    localStorage.removeItem(key);
    const saved = readStored(key);
    const keep = new Set(recent(saved.entries).map(entry => entry.id));
    for (const row of saved.rows) if (!row.entry || !keep.has(row.entry.id)) localStorage.removeItem(row.storageKey);
    result = { entries: recent(readStored(key).entries), persisted: true };
    pending.delete(key);
  } catch { /* Retain explicit pending additions/deletions for the page and the next write. */ }
  memory.set(key, result);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(AI_PROMPT_HISTORY_EVENT));
  return result;
}

export const removeAiPrompt = (key: string, id: string) => changeAiPrompts(key, change => { change.added.delete(id); change.removed.add(id); });
export const clearAiPrompts = (key: string) => changeAiPrompts(key, change => { change.clear = true; change.added.clear(); change.removed.clear(); });
export function rememberAiPrompt(key: string, input: Omit<AiPromptEntry, 'id' | 'createdAt'>): AiPromptArchive {
  const now = Date.now(), random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  const id = `${now}-${String(++sequence).padStart(8, '0')}-${random}`;
  const entry = sanitize([{ ...input, id, createdAt: new Date(now).toISOString() }])[0];
  if (!entry) return loadAiPrompts(key);
  return changeAiPrompts(key, change => { change.added.set(id, entry); change.removed.delete(id); });
}
