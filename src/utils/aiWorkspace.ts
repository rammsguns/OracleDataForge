import type { AccessRole, TabKind } from '../types.ts';
import type { AiTask } from './ai.ts';

/** Shared by the browser and server: navigation proposals never contain executable actions. */
export const AI_IDE_FEATURES = [
  { kind: 'worksheet', title: 'Worksheet', task: 'explain', object: false },
  { kind: 'data', title: 'Table data', task: 'chat', object: true },
  { kind: 'object', title: 'Object editor', task: 'document', object: true },
  { kind: 'run', title: 'Routine runner', task: 'tests', object: true },
  { kind: 'tabledesign', title: 'Table designer', task: 'chat', object: true },
  { kind: 'erd', title: 'ER Diagram', task: 'explain', object: false },
  { kind: 'history', title: 'Query History', task: 'tune', object: false },
  { kind: 'perf', title: 'Performance', task: 'tune', object: false },
  { kind: 'sessions', title: 'Sessions', task: 'troubleshoot', object: false },
  { kind: 'dba', title: 'DBA Advisor', task: 'tune', object: false },
  { kind: 'dbamanager', title: 'DBA Manager', task: 'troubleshoot', object: false },
  { kind: 'deps', title: 'Dependencies', task: 'explain', object: false },
  { kind: 'versions', title: 'Version History', task: 'explain', object: false },
  { kind: 'compile', title: 'Invalid objects', task: 'troubleshoot', object: false },
  { kind: 'joblog', title: 'Job Run Log', task: 'troubleshoot', object: false },
  { kind: 'compare', title: 'Schema Compare', task: 'chat', object: false },
  { kind: 'migration', title: 'Migration', task: 'chat', object: false },
  { kind: 'repository', title: 'PL/SQL Repository', task: 'document', object: false },
  { kind: 'admin', title: 'Workspace Admin', task: 'chat', object: false },
] as const satisfies readonly { kind: TabKind; title: string; task: AiTask; object: boolean }[];
export type AiIdeKind = typeof AI_IDE_FEATURES[number]['kind'];
export interface AiIdeAction { kind: AiIdeKind; title: string; payload?: string }
export interface AiViewContext { feature: AiIdeKind; title: string; capturedAt: string; snapshot: string }

/** Existing table/routine tabs accept a single unqualified identifier. */
export const isAiNavigationName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(value);

export function canOpenAiFeature(kind: string, role: AccessRole | string): boolean {
  if (!AI_IDE_FEATURES.some(feature => feature.kind === kind)) return false;
  if (role === 'Administrator' || role === 'Developer') return true;
  if (role === 'Analyst') return kind === 'data';
  return role === 'Viewer' && ['worksheet', 'data', 'object', 'history', 'deps', 'versions'].includes(kind);
}

/** Validate again in the browser before passing a model proposal to IDE navigation. */
export function validAiIdeAction(value: unknown, role: string): value is AiIdeAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const action = value as AiIdeAction;
  const feature = AI_IDE_FEATURES.find(feature => feature.kind === action.kind);
  return !!feature && canOpenAiFeature(action.kind, role) && action.title === feature.title &&
    (action.payload === undefined || typeof action.payload === 'string' && action.payload.length <= 600 && !/[\x00-\x1f]/.test(action.payload) && !action.payload.startsWith('owned-object:')) &&
    (!feature.object || isAiNavigationName(action.payload)) &&
    (!['deps', 'joblog'].includes(action.kind) || action.payload === undefined || isAiNavigationName(action.payload));
}

export const AI_VIEW_LIMIT = 24000;
/** Bounded, previewable JSON. Tool components explicitly choose the fields they supply. */
export function aiSnapshot(data: unknown, limit = AI_VIEW_LIMIT): string {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(data, (key, value: unknown) => {
    if (/password|passwd|secret|api.?key|private.?key|client.?key|signing.?key|encryption.?key|credential|authorization|wallet|token|passphrase|cookie/i.test(key)) return '[omitted]';
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[repeated reference]';
      seen.add(value);
      if (value instanceof Set) return [...value];
    }
    return typeof value === 'bigint' ? String(value) : value;
  }, 2) ?? '{}';
  if (text.length <= limit) return text;
  const warning = 'Partial view snapshot. Remaining content omitted; ask for narrower evidence.';
  let end = Math.min(text.length, limit);
  while (end > 0) {
    const result = JSON.stringify({ truncated: true, warning, excerpt: text.slice(0, end) });
    if (result.length <= limit) return result;
    end -= Math.max(1, result.length - limit);
  }
  return JSON.stringify({ truncated: true, warning });
}
