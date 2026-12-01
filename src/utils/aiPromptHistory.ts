import { AI_TASKS, type AiTask, type AiTurn } from './ai';
import type { SessionInfo } from './api';

export interface AiPromptEntry {
  id: string;
  createdAt: string;
  question: string;
  action: AiTask;
  objectName: string;
  viewTitle: string;
  conversationId?: string;
  response?: { content: string; state: NonNullable<AiTurn['state']> };
}
export interface AiConversation { id: string; entries: AiPromptEntry[]; turns: AiTurn[] }
export interface AiPromptArchive { entries: AiPromptEntry[]; persisted: boolean }
export const AI_PROMPT_HISTORY_EVENT = 'dataforge-ai-prompt-history';
export const AI_PROMPT_LIMIT = 100;
export const AI_HISTORY_CHAR_LIMIT = 1600000;
const ANSWER_CHAR_LIMIT = 200000;
const memory = new Map<string, AiPromptArchive>();
interface Pending { added: Map<string, AiPromptEntry>; responses: Map<string, NonNullable<AiPromptEntry['response']>>; removed: Set<string>; clear: boolean }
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
    if (item.conversationId !== undefined && (typeof item.conversationId !== 'string' || !item.conversationId || item.conversationId.length > 100)) return false;
    if (item.response !== undefined && (!item.conversationId || !item.response || typeof item.response !== 'object' || typeof item.response.content !== 'string' || item.response.content.length > ANSWER_CHAR_LIMIT || !['streaming', 'complete', 'incomplete', 'cancelled', 'error'].includes(item.response.state))) return false;
    ids.add(item.id);
    chars += item.question.length + item.objectName.length + item.viewTitle.length + (item.response?.content.length ?? 0);
    return ids.size <= AI_PROMPT_LIMIT && chars <= AI_HISTORY_CHAR_LIMIT;
  }).map(({ id, createdAt, question, action, objectName, viewTitle, conversationId, response }) => ({ id, createdAt, question, action, objectName, viewTitle, ...(conversationId ? { conversationId } : {}), ...(response ? { response: { content: response.content, state: response.state } } : {}) }));
}

const entryKey = (key: string, id: string) => `${key}:entry:${encodeURIComponent(id)}`;
const responseKey = (key: string, id: string) => `${key}:reply:${encodeURIComponent(id)}`;
function parse(raw: string | null, array = false): AiPromptEntry[] {
  // Malformed data is empty history, not a storage-access failure.
  try { return raw && raw.length <= (array ? 1600000 : 1300000) ? sanitize(array ? JSON.parse(raw) : [JSON.parse(raw)]) : []; }
  catch { return []; }
}
function recent(entries: AiPromptEntry[]): AiPromptEntry[] {
  return sanitize([...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)));
}
function readStored(key: string) {
  const prefix = `${key}:entry:`;
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((item): item is string => !!item && item.startsWith(prefix));
  const rows = keys.map(storageKey => {
    let entry = parse(localStorage.getItem(storageKey))[0];
    if (entry?.conversationId) {
      const raw = localStorage.getItem(responseKey(key, entry.id));
      try { if (raw && raw.length <= 1300000) entry = sanitize([{ ...entry, response: JSON.parse(raw) }])[0] ?? entry; }
      catch { /* A corrupt reply does not remove its question. */ }
    }
    return { storageKey, entry: entry && storageKey === entryKey(key, entry.id) ? entry : undefined };
  });
  const replies = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((item): item is string => !!item && item.startsWith(`${key}:reply:`));
  const legacy = parse(localStorage.getItem(key), true);
  return { rows, replies, legacy, entries: [...rows.flatMap(row => row.entry ? [row.entry] : []), ...legacy] };
}
function apply(entries: AiPromptEntry[], change?: Pending): AiPromptEntry[] {
  const rows = change ? [...change.added.values(), ...(change.clear ? [] : entries.filter(entry => !change.removed.has(entry.id) && !change.added.has(entry.id)))] : entries;
  return recent(rows.map(entry => change?.responses.has(entry.id) ? { ...entry, response: change.responses.get(entry.id)! } : entry));
}
export function loadAiPrompts(key: string): AiPromptArchive {
  try {
    const result = { entries: apply(readStored(key).entries, pending.get(key)), persisted: !pending.has(key) };
    memory.set(key, result);
    return result;
  } catch { return { entries: apply(memory.get(key)?.entries ?? [], pending.get(key)), persisted: false }; }
}

/** Immutable questions anchor separate reply records. Late replies cannot resurrect deleted questions. */
function changeAiPrompts(key: string, update: (change: Pending) => void): AiPromptArchive {
  const previous = loadAiPrompts(key);
  const change = pending.get(key) ?? { added: new Map<string, AiPromptEntry>(), responses: new Map<string, NonNullable<AiPromptEntry['response']>>(), removed: new Set<string>(), clear: false };
  update(change);
  pending.set(key, change);
  let result: AiPromptArchive = { entries: apply(previous.entries, change), persisted: false };
  const retained = new Set(result.entries.map(entry => entry.id));
  for (const id of change.added.keys()) if (!retained.has(id)) change.added.delete(id);
  try {
    const current = readStored(key);
    if (change.clear) {
      for (const row of current.rows) localStorage.removeItem(row.storageKey);
      for (const storageKey of current.replies) localStorage.removeItem(storageKey);
      localStorage.removeItem(key);
      change.clear = false;
    }
    else {
      // Preserve earlier single-record history when upgrading to per-prompt records.
      for (const entry of current.legacy) if (!change.removed.has(entry.id) && !localStorage.getItem(entryKey(key, entry.id))) localStorage.setItem(entryKey(key, entry.id), JSON.stringify(entry));
    }
    for (const id of change.removed) { localStorage.removeItem(entryKey(key, id)); localStorage.removeItem(responseKey(key, id)); }
    for (const entry of change.added.values()) {
      localStorage.setItem(entryKey(key, entry.id), JSON.stringify(entry));
      change.added.delete(entry.id);
    }
    for (const [id, response] of change.responses) {
      if (localStorage.getItem(entryKey(key, id))) localStorage.setItem(responseKey(key, id), JSON.stringify(response));
      change.responses.delete(id);
    }
    localStorage.removeItem(key);
    const saved = readStored(key);
    const keep = new Set(recent(saved.entries).map(entry => entry.id));
    for (const row of saved.rows) if (!row.entry || !keep.has(row.entry.id)) localStorage.removeItem(row.storageKey);
    const keepReplies = new Set([...keep].map(id => responseKey(key, id)));
    for (const storageKey of saved.replies) if (!keepReplies.has(storageKey)) localStorage.removeItem(storageKey);
    result = { entries: recent(readStored(key).entries), persisted: true };
    pending.delete(key);
  } catch { /* Retain explicit pending additions/deletions for the page and the next write. */ }
  memory.set(key, result);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(AI_PROMPT_HISTORY_EVENT));
  return result;
}

export const removeAiPrompt = (key: string, id: string) => changeAiPrompts(key, change => { change.added.delete(id); change.responses.delete(id); change.removed.add(id); });
export const clearAiPrompts = (key: string) => changeAiPrompts(key, change => { change.clear = true; change.added.clear(); change.responses.clear(); change.removed.clear(); });
function newEntry(input: Omit<AiPromptEntry, 'id' | 'createdAt'>): AiPromptEntry | undefined {
  const now = Date.now(), random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  const id = `${now}-${String(++sequence).padStart(8, '0')}-${random}`;
  return sanitize([{ ...input, id, createdAt: new Date(now).toISOString() }])[0];
}
export function rememberAiPrompt(key: string, input: Omit<AiPromptEntry, 'id' | 'createdAt'>): AiPromptArchive {
  const entry = newEntry(input);
  if (!entry) return loadAiPrompts(key);
  return changeAiPrompts(key, change => { change.added.set(entry.id, entry); change.removed.delete(entry.id); });
}

export function startAiExchange(key: string, input: Pick<AiPromptEntry, 'question' | 'action' | 'objectName' | 'viewTitle'>, conversationId?: string) {
  const entry = newEntry(input);
  if (!entry) return { entry: undefined, archive: loadAiPrompts(key) };
  entry.conversationId = conversationId ?? entry.id;
  entry.response = { content: '', state: 'streaming' };
  return { entry, archive: changeAiPrompts(key, change => { change.added.set(entry.id, entry); }) };
}

export function saveAiResponse(key: string, id: string, response: NonNullable<AiPromptEntry['response']>): AiPromptArchive {
  const archive = loadAiPrompts(key), entry = archive.entries.find(item => item.id === id);
  // A deleted or expired conversation must not reappear when its request finishes.
  if (!entry?.conversationId) return archive;
  const shortened = response.content.length > ANSWER_CHAR_LIMIT;
  const saved = shortened ? { content: `${response.content.slice(0, ANSWER_CHAR_LIMIT - 100)}\n\n[Saved answer shortened at the history storage limit.]`, state: 'incomplete' as const } : { content: response.content, state: response.state };
  return changeAiPrompts(key, change => { change.responses.set(id, saved); });
}

export function aiConversations(entries: AiPromptEntry[]): AiConversation[] {
  const groups = new Map<string, AiPromptEntry[]>();
  for (const entry of recent(entries)) {
    const id = entry.conversationId ?? entry.id;
    groups.set(id, [...groups.get(id) ?? [], entry]);
  }
  return [...groups].map(([id, rows]) => {
    const ordered = [...rows].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
    const turns: AiTurn[] = ordered.flatMap(entry => entry.response ? [
      { id: `${entry.id}-user`, role: 'user' as const, content: `[${AI_TASKS.find(task => task.id === entry.action)!.label}] ${entry.question}${entry.objectName ? `\nObject: ${entry.objectName}` : ''}` },
      { id: `${entry.id}-assistant`, role: 'assistant' as const, content: entry.response.content, state: entry.response.state === 'streaming' ? 'cancelled' as const : entry.response.state },
    ] : []);
    return { id, entries: ordered, turns };
  });
}

export const removeAiConversation = (key: string, id: string) => {
  const entries = loadAiPrompts(key).entries.filter(entry => (entry.conversationId ?? entry.id) === id);
  return changeAiPrompts(key, change => { for (const entry of entries) { change.added.delete(entry.id); change.responses.delete(entry.id); change.removed.add(entry.id); } });
};
