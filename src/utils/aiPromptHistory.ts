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
const stored = new Map<string, string | null>();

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

export function loadAiPrompts(key: string): AiPromptArchive {
  let raw: string | null;
  try { raw = localStorage.getItem(key); }
  catch { return { entries: memory.get(key)?.entries ?? [], persisted: false }; }
  const pending = memory.get(key);
  if (pending && !pending.persisted && (!stored.has(key) || raw === stored.get(key))) return pending;
  stored.set(key, raw);
  let entries: AiPromptEntry[] = [];
  // Corrupt history is empty; it does not imply that browser storage is unavailable.
  try { if (raw && raw.length <= 1600000) entries = sanitize(JSON.parse(raw)); }
  catch { /* Ignore malformed browser data. The next write replaces it. */ }
  const result = { entries, persisted: true };
  memory.set(key, result);
  return result;
}

export function writeAiPrompts(key: string, entries: AiPromptEntry[]): AiPromptArchive {
  const result = { entries: sanitize(entries), persisted: true };
  try {
    stored.set(key, localStorage.getItem(key));
    if (result.entries.length) localStorage.setItem(key, JSON.stringify(result.entries));
    else localStorage.removeItem(key);
  } catch { result.persisted = false; }
  memory.set(key, result);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(AI_PROMPT_HISTORY_EVENT));
  return result;
}

export function rememberAiPrompt(key: string, input: Omit<AiPromptEntry, 'id' | 'createdAt'>): AiPromptArchive {
  const id = globalThis.crypto?.randomUUID?.() ?? `prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return writeAiPrompts(key, [{ ...input, id, createdAt: new Date().toISOString() }, ...loadAiPrompts(key).entries]);
}
