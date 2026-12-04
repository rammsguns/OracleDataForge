const STORAGE_PREFIX = "dataforge.editor.folds.v1.";

export interface FoldSpan {
  from: number;
  to: number;
}

export interface FoldViewport {
  anchor: number;
  head: number;
  top: number;
  left: number;
}

interface FoldPreference {
  sourceId: string;
  spans: FoldSpan[];
}

// Keep fold preferences separate from source storage. The length and fingerprint keep
// old offsets from being applied to a changed source, and no SQL text is stored here.
function fingerprint(source: string) {
  const text = source.replace(/\r\n?/g, "\n");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return text.length + ":" + (hash >>> 0).toString(36);
}

export const worksheetFoldKey = (tabId: string) => JSON.stringify(["worksheet", tabId]);
export const plsqlFoldKey = (identity: string) => JSON.stringify(["plsql", identity]);

const fileFoldKey = (fileName: string) => JSON.stringify(["sql-file", fileName]);
const memory = new Map<string, FoldPreference[]>();
const viewports = new Map<string, { sourceId: string; viewport: FoldViewport }>();

function load(key: string): FoldPreference[] {
  const cached = memory.get(key);
  if (cached) return cached;
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_PREFIX + key) ?? "null");
    return Array.isArray(stored) ? stored : [];
  } catch { return []; }
}

function store(key: string, entries: FoldPreference[]) {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(entries));
    memory.delete(key);
  } catch { memory.set(key, entries); }
}

export function readSqlFolds(key: string | undefined, source: string, fileName?: string) {
  if (!key) return;
  const id = fingerprint(source);
  const length = Number(id.slice(0, id.indexOf(":")));
  const forSource = (entry: FoldPreference) => entry?.sourceId === id && Array.isArray(entry.spans);
  const saved = load(key).find(forSource) ?? (fileName ? load(fileFoldKey(fileName)).find(forSource) : undefined);
  return saved?.spans.filter(span =>
    span && Number.isInteger(span.from) && Number.isInteger(span.to) && span.from >= 0 && span.from < span.to && span.to <= length,
  );
}

export function saveSqlFolds(key: string | undefined, source: string, spans: FoldSpan[], fileName?: string) {
  if (!key) return;
  const sourceId = fingerprint(source);
  const preference = { sourceId, spans };
  store(key, [preference]);
  if (fileName) {
    const fileKey = fileFoldKey(fileName);
    const previous = load(fileKey).filter(entry => entry?.sourceId !== sourceId);
    // Keep a short history for saved revisions without writing a new key for each edit.
    store(fileKey, [...previous.slice(-7), preference]);
  }
}

export function readFoldViewport(key: string | undefined, source: string) {
  const saved = key ? viewports.get(key) : undefined;
  return saved?.sourceId === fingerprint(source) ? saved.viewport : undefined;
}

export function saveFoldViewport(key: string | undefined, source: string, viewport: FoldViewport) {
  if (!key) return;
  const sourceId = fingerprint(source);
  // A worksheet's close handler can remove its preferences before the editor unmounts.
  if (!load(key).some(entry => entry?.sourceId === sourceId && entry.spans?.length)) return;
  viewports.delete(key);
  viewports.set(key, { sourceId, viewport });
  const oldest = viewports.keys().next().value;
  if (viewports.size > 64 && oldest) viewports.delete(oldest);
}

export function forgetWorksheetFolds(tabId: string) {
  const key = worksheetFoldKey(tabId);
  memory.delete(key);
  viewports.delete(key);
  try { localStorage.removeItem(STORAGE_PREFIX + key); }
  catch { /* A closed tab can still be removed with browser storage disabled. */ }
}
