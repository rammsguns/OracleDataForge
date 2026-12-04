import { isServerOutputOn, isWorksheetClientDirective, worksheetStatement, worksheetStatements } from "../utils/worksheetStatement";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AccessRole,
  Connection,
  HistoryEntry,
  ResultSet,
  Tab,
  TabKind,
  Toast,
} from "../types";
import { api, type ExplainResult, type SessionInfo, type RowChangeRequest, type RowChangeResult } from "../utils/api";
import { ConnectionStatusRequests, isConnectionFailure } from "../utils/connectionStatus";
import { discardEditsFor, objectEditIdentity } from "../utils/editBuffers";
import { objectTabType } from "../utils/ownedObject";
import { forgetWorksheetFolds } from "../utils/sqlFoldPreferences";
import { discardTableBuffer } from "../utils/tableBuffers";
import { discardDataPreview } from "../utils/dataBrowserCache";
import { destructiveCheck, formatSql, isReadOnlySql } from "../utils/sql";
import { useFontSizePreference } from "../utils/useFontSizePreference";
import { EMPTY_WORKSHEET_FIND, type WorksheetFindState } from "../utils/worksheetMarks";

export interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

interface Store {
  /** The role the server actually authenticated this browser as (see /api/session) —
   *  "Viewer" (the most restrictive) until that first response lands, so nothing flashes
   *  full access before the real answer is known. This can no longer be self-selected;
   *  it reflects who's really logged in and is what the server will enforce regardless. */
  accessRole: AccessRole;
  session: SessionInfo | null;
  refreshSession: () => Promise<void>;

  theme: "dark" | "light";
  toggleTheme: () => void;

  sidebarOpen: boolean;
  toggleSidebar: () => void;

  connections: Connection[];
  recentConnectionIds: string[];
  addConnection: (c: Connection) => void;
  updateConnection: (c: Connection) => void;
  reportConnectionError: (id: string, message: string) => void;
  captureConnectionStatus: (id: string) => () => boolean;
  removeConnection: (id: string) => void;
  /** close the pooled sessions of a live connection (it stays saved) */
  disconnectConn: (id: string) => Promise<void>;
  /** close the sessions of every connected connection in one pass */
  disconnectAll: () => Promise<void>;
  /** close and re-open the sessions of a live connection, and make it the active one */
  reconnectConn: (id: string) => Promise<void>;
  /** connection being edited in the wizard, or null when creating a new one */
  editingConn: Connection | null;
  setEditingConn: (c: Connection | null) => void;
  activeConnId: string;
  setActiveConnId: (id: string) => void;

  reopenWorksheets: boolean;
  setReopenWorksheets: (enabled: boolean) => void;
  worksheetMenuFontSize: number;
  setWorksheetMenuFontSize: (size: number) => void;
  appFontSize: number;
  setAppFontSize: (size: number) => void;
  worksheetSaveError: boolean;
  tabs: Tab[];
  activeTabId: string;
  openTab: (kind: TabKind, title: string, payload?: string, routineSource?: Tab["routineSource"], objectType?: string, targetConnectionId?: string) => void;
  closeTab: (id: string) => void;
  setActiveTabId: (id: string) => void;
  /** mark a tab as having unsaved changes (shows a dot; closing asks for confirmation) */
  setTabDirty: (id: string, dirty: boolean) => void;
  /** force schema-dependent views (sidebar tree, Versions tab) to refetch */
  bumpSchema: () => void;
  /**
   * Re-read only these tree groups (Packages, Views…), leaving the rest of the loaded
   * catalog alone. `bumpSchema` drops the whole thing and costs ~17 queries against the
   * dictionary — far too much to repaint a handful of icons after a compile.
   */
  refreshGroups: (labels: string[]) => void;
  /** { labels, seq } — the Sidebar watches `seq` so the same labels can be requested twice */
  groupRefresh: { labels: string[]; seq: number };

  sql: string;
  setSql: (s: string) => void;
  setSqlSelection: (start: number, end: number) => void;
  worksheetFind: WorksheetFindState;
  setWorksheetFind: (find: WorksheetFindState) => void;
  running: boolean;
  autoCommit: boolean;
  transactionBusy: boolean;
  toggleAutoCommit: () => void;
  finishTransaction: (action: 'COMMIT' | 'ROLLBACK', close?: boolean, id?: string) => Promise<void>;
  getTransactionId: (id: string) => string | undefined;
  isAutoCommit: (id: string) => boolean;
  changeTableRow: (id: string, request: RowChangeRequest, confirmed?: boolean) => Promise<RowChangeResult>;
  result: ResultSet | null;
  runSql: (override?: string) => void;
  doFormat: () => void;
  planVisible: boolean;
  setPlanVisible: (v: boolean) => void;
  /** real execution plan of the current worksheet SQL (null until Explain is run) */
  plan: ExplainResult | null;
  planLoading: boolean;
  /** fetch the live EXPLAIN PLAN for the current worksheet statement */
  runExplain: () => void;
  /** increments when a live DDL statement succeeds — schema views should refetch */
  schemaBump: number;

  history: HistoryEntry[];
  toggleFavorite: (id: string) => void;
  /** clear the query log (favorites are kept — they're the user's saved queries) */
  clearHistory: () => void;

  /** place generated or restored SQL into the active worksheet without executing it */
  insertSql: (sql: string) => void;
  openSqlWorksheet: (sql: string, title: string, connectionId?: string, fileName?: string) => void;

  toasts: Toast[];
  toast: (kind: Toast["kind"], text: string) => void;
  dismissToast: (id: number) => void;

  confirm: ConfirmState | null;
  askConfirm: (c: ConfirmState) => void;
  closeConfirm: () => void;

  wizardOpen: boolean;
  setWizardOpen: (v: boolean) => void;
  importOpen: boolean;
  setImportOpen: (v: boolean) => void;
  /** the "export connections to an encrypted file" dialog */
  exportConnsOpen: boolean;
  setExportConnsOpen: (v: boolean) => void;
  /** the "import connections from an encrypted file" dialog */
  importConnsOpen: boolean;
  setImportConnsOpen: (v: boolean) => void;
  /** re-read the backend registry — what an import lands in */
  refreshConnections: () => Promise<void>;

  selectedObject: string | null;
  setSelectedObject: (o: string | null) => void;

  /**
   * Table whose Data tab should open straight into edit mode, set by "Edit data…" in the
   * tree. Tabs are keyed by kind+payload, so the mode cannot ride along in the payload
   * without opening a second tab for the same table — the Data Browser reads this on mount
   * and clears it.
   */
  editDataRequest: string | null;
  setEditDataRequest: (table: string | null) => void;
}

/**
 * The schema statements actually run in: the connected Oracle user. The service
 * name identifies the database service, not a schema.
 */
export function schemaOf(conn?: Connection): string | null {
  if (!conn) return null;
  return conn.user.toUpperCase();
}

const Ctx = createContext<Store | null>(null);

let tabSeq = 10;
let toastSeq = 1;
let histSeq = 100;

const BASE_TABS: Tab[] = [{ id: "t1", kind: "worksheet", title: "Worksheet 1" }];

const CONN_STORAGE_KEY = "dataforge-connections";
/** Colours for connections rehydrated from the backend (the wizard picks its own). */
const CONN_COLORS = ["#4f8ef7", "#f4b13e", "#3fbf7f", "#e0665a", "#a97bf0", "#3fb8c4"];
const HIST_STORAGE_KEY = "dataforge-history";
const HIST_MAX = 200;

/* ---- Panel layout (collapsed state + widths) ---- */

const LAYOUT_STORAGE_KEY = "dataforge-layout";

export interface LayoutPrefs {
  sidebarOpen: boolean;
  sidebarWidth: number;
}

export const LAYOUT_DEFAULTS: LayoutPrefs = {
  sidebarOpen: true,
  sidebarWidth: 264,
};

/** How the workspace was last arranged. Collapsing a panel is a deliberate act to gain
 *  editor width — it would be undone by every reload if we didn't remember it. Widths
 *  ride along in the same key; App.tsx clamps them to each panel's own min/max. */
export function loadLayout(): LayoutPrefs {
  try {
    const j = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "{}") as Partial<LayoutPrefs>;
    const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
    return {
      sidebarOpen: j.sidebarOpen !== false,
      sidebarWidth: num(j.sidebarWidth, LAYOUT_DEFAULTS.sidebarWidth),
    };
  } catch {
    return LAYOUT_DEFAULTS;
  }
}

/** Merge a change into the stored layout (each caller owns only its own fields). */
export function saveLayout(patch: Partial<LayoutPrefs>) {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ ...loadLayout(), ...patch }));
  } catch {
    /* storage unavailable (private mode) — the layout just won't persist */
  }
}

const INITIAL_SQL = `-- Select a live connection in the sidebar and write your SQL here.
-- Ctrl+Enter runs the statement.
`;

/** User-created connections persisted in the browser (passwords stay server-side).
 *  Only live connections survive a reload — sample/demo connections no longer exist.
 *  They all come back as "idle" (not connected): nothing opens a database session
 *  until the user asks for one, and a stored "connected" would be a lie anyway
 *  because the pools of the previous page do not survive the reload. */
function loadStoredConnections(): Connection[] {
  try {
    const arr = JSON.parse(localStorage.getItem(CONN_STORAGE_KEY) ?? "[]") as Connection[];
    return arr
      .filter((c) => c && typeof c.id === "string" && c.live === true)
      .map((c) => ({ ...c, status: "idle" as const }));
  } catch {
    return [];
  }
}

/** Query history persisted in the browser so runs survive a page reload.
 *  Stores only statement metadata + SQL text (never result rows), newest first,
 *  capped to the most recent HIST_MAX entries. Favorites and tags persist too. */
function loadStoredHistory(): HistoryEntry[] {
  try {
    const arr = JSON.parse(localStorage.getItem(HIST_STORAGE_KEY) ?? "[]") as HistoryEntry[];
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((e) => e && typeof e.id === "string" && typeof e.sql === "string")
      .map((e) => ({ ...e, favorite: !!e.favorite, tags: Array.isArray(e.tags) ? e.tags : [] }))
      .slice(0, HIST_MAX);
  } catch {
    return [];
  }
}

const WORKSHEET_STORAGE_KEY = "dataforge.worksheets.v1";
const REOPEN_WORKSHEETS_KEY = "dataforge.worksheets.reopen";

function loadWorksheets(): { tabs: Tab[]; sql: Record<string, string>; activeId: string } {
  const fallback = { tabs: BASE_TABS, sql: { t1: INITIAL_SQL }, activeId: "t1" };
  try {
    if (localStorage.getItem(REOPEN_WORKSHEETS_KEY) === "false") return fallback;
    const saved = JSON.parse(localStorage.getItem(WORKSHEET_STORAGE_KEY) ?? "null");
    if (!saved || saved.version !== 1 || !Array.isArray(saved.tabs)) return fallback;
    const ids = new Set<string>();
    const tabs: Tab[] = [];
    const sql: Record<string, string> = {};
    for (const item of saved.tabs) {
      if (!item || typeof item.id !== "string" || !/^t[0-9]+$/.test(item.id) ||
          ids.has(item.id) || typeof item.title !== "string" || typeof item.sql !== "string") continue;
      ids.add(item.id);
      tabs.push({ id: item.id, kind: "worksheet", title: item.title, payload: typeof item.payload === "string" ? item.payload : undefined,
        connectionId: typeof item.connectionId === "string" ? item.connectionId : undefined,
        worksheetFileName: typeof item.worksheetFileName === "string" ? item.worksheetFileName : undefined });
      sql[item.id] = item.sql;
    }
    if (!tabs.length) return fallback;
    tabSeq = Math.max(tabSeq, ...tabs.map((tab) => Number(tab.id.slice(1)) + 1));
    return { tabs, sql, activeId: ids.has(saved.activeId) ? saved.activeId : tabs[0].id };
  } catch { return fallback; }
}

export function StudioProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const accessRole: AccessRole = session?.role ?? "Viewer";
  const [theme, setTheme] = useState<"dark" | "light">("light");
  const [sidebarOpen, setSidebarOpen] = useState(() => loadLayout().sidebarOpen);
  const [connections, setConnections] = useState<Connection[]>(loadStoredConnections);
  const [selectedConnId, setSelectedConnId] = useState(() => loadStoredConnections()[0]?.id ?? "");
  const [initialWorksheets] = useState(loadWorksheets);
  const [tabs, setTabs] = useState<Tab[]>(() => initialWorksheets.tabs.map(tab => ({ ...tab, connectionId: tab.connectionId ?? selectedConnId })));
  const [activeTabId, setActiveTabId] = useState(initialWorksheets.activeId);
  const activeWorksheet = tabs.find(tab => tab.id === activeTabId && tab.kind === "worksheet");
  const activeConnId = activeWorksheet?.connectionId ?? selectedConnId;
  const connectionSelection = useRef({ tabId: activeWorksheet?.id, connectionId: activeConnId });
  connectionSelection.current = { tabId: activeWorksheet?.id, connectionId: activeConnId };
  const setActiveConnId = useCallback((next: string | ((previous: string) => string)) => {
    const { tabId, connectionId } = connectionSelection.current;
    const id = typeof next === "function" ? next(connectionId) : next;
    connectionSelection.current.connectionId = id;
    setSelectedConnId(id);
    if (tabId) setTabs(previous => previous.map(tab => tab.id === tabId ? { ...tab, connectionId: id } : tab));
  }, []);
  const [recentConnectionIds, setRecentConnectionIds] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('dataforge.connections.recent') ?? '[]');
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch { return []; }
  });
  useEffect(() => {
    if (!activeConnId) return;
    setRecentConnectionIds(previous => [activeConnId, ...previous.filter(id => id !== activeConnId)].slice(0, 200));
  }, [activeConnId]);
  useEffect(() => {
    try { localStorage.setItem('dataforge.connections.recent', JSON.stringify(recentConnectionIds)); }
    catch { /* Connection selection still works when browser storage is unavailable. */ }
  }, [recentConnectionIds]);
  const [reopenWorksheets, setReopenWorksheets] = useState(() => {
    try { return localStorage.getItem(REOPEN_WORKSHEETS_KEY) !== "false"; } catch { return true; }
  });
  const [worksheetSaveError, setWorksheetSaveError] = useState(false);
  const [worksheetMenuFontSize, setWorksheetMenuFontSize] = useFontSizePreference("dataforge-worksheet-menu-font-size", 8);
  const [appFontSize, setAppFontSize] = useFontSizePreference("dataforge-app-font-size", 13);
  const [worksheetSql, setWorksheetSql] = useState<Record<string, string>>(initialWorksheets.sql);
  const worksheetSnapshot = useRef("");
  worksheetSnapshot.current = useMemo(() => JSON.stringify({
    version: 1,
    activeId: activeTabId,
    tabs: tabs.filter((tab) => tab.kind === "worksheet").map((tab) => ({
      id: tab.id, title: tab.title, payload: tab.payload, connectionId: tab.connectionId,
      worksheetFileName: tab.worksheetFileName, sql: worksheetSql[tab.id] ?? "",
    })),
  }), [activeTabId, tabs, worksheetSql]);
  const saveWorksheets = useCallback(() => {
    try {
      localStorage.setItem(WORKSHEET_STORAGE_KEY, worksheetSnapshot.current);
      setWorksheetSaveError(false);
    } catch { setWorksheetSaveError(true); }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(saveWorksheets, 300);
    return () => window.clearTimeout(timer);
  }, [tabs, worksheetSql, activeTabId, saveWorksheets]);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "hidden") saveWorksheets(); };
    window.addEventListener("pagehide", saveWorksheets);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", saveWorksheets);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [saveWorksheets]);
  useEffect(() => {
    try { localStorage.setItem(REOPEN_WORKSHEETS_KEY, String(reopenWorksheets)); }
    catch { setWorksheetSaveError(true); }
  }, [reopenWorksheets]);
  const worksheetId = tabs.find((tab) => tab.id === activeTabId && tab.kind === "worksheet")?.id
    ?? tabs.find((tab) => tab.kind === "worksheet")?.id ?? "t1";
  const worksheetIdRef = useRef(worksheetId);
  worksheetIdRef.current = worksheetId;
  const sql = worksheetSql[worksheetId] ?? "";
  // Find and its marks belong to the open tab and are kept out of the autosave snapshot.
  const [worksheetFindById, setWorksheetFindById] = useState<Record<string, WorksheetFindState>>({});
  const worksheetFind = worksheetFindById[worksheetId] ?? EMPTY_WORKSHEET_FIND;
  const setWorksheetFind = useCallback((find: WorksheetFindState) => {
    setWorksheetFindById(previous => ({ ...previous, [worksheetId]: find }));
  }, [worksheetId]);
  const setSql = useCallback((next: string | ((previous: string) => string)) => {
    const id = worksheetIdRef.current;
    setWorksheetSql((previous) => ({
      ...previous,
      [id]: typeof next === "function" ? next(previous[id] ?? "") : next,
    }));
  }, []);
  const [running, setRunning] = useState(false);
  const [transactions, setTransactions] = useState<Record<string, string>>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('dataforge.worksheet.sessions') ?? '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved)
        ? Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {};
    } catch { return {}; }
  });
  const transactionsRef = useRef(transactions);
  transactionsRef.current = transactions;
  const [transactionBusy, setTransactionBusy] = useState(false);
  const worksheetBusy = useRef(false);
  // A manual session is opened lazily on the first run. Absence of a session must
  // never imply permission to auto-commit a new connection's worksheet.
  const [autoCommitEnabled, setAutoCommitEnabled] = useState<Record<string, boolean>>({});
  const autoCommitEnabledRef = useRef(autoCommitEnabled);
  autoCommitEnabledRef.current = autoCommitEnabled;
  const autoCommit = autoCommitEnabled[activeConnId] === true;
  useEffect(() => {
    try { sessionStorage.setItem('dataforge.worksheet.sessions', JSON.stringify(transactions)); } catch { /* unavailable */ }
  }, [transactions]);
  // Result, plan and plan visibility are kept per worksheet tab so switching tabs preserves them.
  const [results, setResults] = useState<Record<string, ResultSet | null>>({});
  const [planVisibles, setPlanVisibles] = useState<Record<string, boolean>>({});
  const [plans, setPlans] = useState<Record<string, ExplainResult | null>>({});
  const result = results[worksheetId] ?? null;
  const planVisible = planVisibles[worksheetId] ?? false;
  const plan = plans[worksheetId] ?? null;
  const setResultFor = useCallback((id: string, value: ResultSet | null) => setResults((p) => ({ ...p, [id]: value })), []);
  const setPlanFor = useCallback((id: string, value: ExplainResult | null) => setPlans((p) => ({ ...p, [id]: value })), []);
  const setPlanVisible = useCallback((value: boolean) => setPlanVisibles((p) => ({ ...p, [worksheetIdRef.current]: value })), []);
  const [planLoading, setPlanLoading] = useState(false);
  const explainRequest = useRef<{ connId: string } | null>(null);
  const [schemaBump, setSchemaBump] = useState(0);
  const [groupRefresh, setGroupRefresh] = useState<{ labels: string[]; seq: number }>({ labels: [], seq: 0 });
  const [history, setHistory] = useState<HistoryEntry[]>(loadStoredHistory);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<Connection | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exportConnsOpen, setExportConnsOpen] = useState(false);
  const [importConnsOpen, setImportConnsOpen] = useState(false);
  const [selectedObject, setSelectedObject] = useState<string | null>(null);
  const [editDataRequest, setEditDataRequest] = useState<string | null>(null);

  const sqlSelection = useRef({ start: 0, end: 0, source: sql });
  const setSqlSelection = useCallback((start: number, end: number) => { sqlSelection.current = { start, end, source: sqlRef.current }; }, []);
  const sqlRef = useRef(sql);
  sqlRef.current = sql;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeConnRef = useRef<Connection | undefined>(undefined);
  activeConnRef.current = connections.find((c) => c.id === activeConnId);
  const connectionsRef = useRef<Connection[]>(connections);
  connectionsRef.current = connections;

  useEffect(() => {
    document.documentElement.classList.toggle("light", theme === "light");
  }, [theme]);

  const refreshSession = useCallback(async () => {
    try {
      setSession(await api.session());
    } catch {
      // network hiccup or a 401 mid-flight (browser re-prompting for Basic auth) — the
      // next successful call will refresh this; staying on the last-known role is safer
      // than silently granting a permissive default.
    }
  }, []);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  // remember which side panels the user collapsed (see loadLayout)
  useEffect(() => {
    saveLayout({ sidebarOpen });
  }, [sidebarOpen]);

  // keep user-created connections across page reloads
  useEffect(() => {
    try {
      localStorage.setItem(CONN_STORAGE_KEY, JSON.stringify(connections));
    } catch {
      /* storage unavailable (private mode) — connections just won't persist */
    }
  }, [connections]);

  // Reconcile with the backend registry. localStorage paints instantly (no flash of an empty
  // list) but it is per-browser: a different browser, profile or machine used to show "No
  // connections yet" while the server still held them. The registry is the owner of *which*
  // connections exist; localStorage only keeps the per-browser colour. Nothing here opens a
  // session — everything comes back `idle`, as on any reload.
  //
  // Called once on mount, and again after an import, which is the one way the registry gains
  // connections this browser has never seen.
  const refreshConnections = useCallback(async () => {
    try {
      const { connections: stored } = await api.list();
      setConnections((prev) => {
        const byId = new Map(prev.map((c) => [c.id, c]));
        return stored.map((s, i) => {
          const old = byId.get(s.id);
          return {
            id: s.id,
            name: s.name,
            engine: s.engine as Connection["engine"],
            host: s.host,
            port: s.port,
            user: s.user,
            database: s.database,
            readOnly: s.readOnly,
            role: s.role,
            authMode: s.authMode,
            walletId: s.walletId,
            live: true,
            status: "idle" as const,
            // keep the colour this browser already showed, so the list doesn't reshuffle
            color: old?.color ?? CONN_COLORS[i % CONN_COLORS.length],
          };
        });
      });
      // Point the active connection at something that exists. It is seeded from
      // localStorage, so a fresh browser (or one whose connection was deleted elsewhere)
      // held "" or a dead id — and every `activeConn` lookup then came back undefined,
      // which the panels used to read as "not live" and answer with sample data.
      setActiveConnId((cur) => (stored.some((c) => c.id === cur) ? cur : stored[0]?.id ?? ""));
    } catch {
      /* backend unreachable — keep whatever localStorage had rather than blanking the list */
    }
  }, []);

  // on mount: create/edit/delete update `connections` directly, so nothing else has to re-read
  useEffect(() => {
    void refreshConnections();
  }, [refreshConnections]);

  // keep query history across page reloads (capped to the most recent HIST_MAX)
  useEffect(() => {
    try {
      localStorage.setItem(HIST_STORAGE_KEY, JSON.stringify(history.slice(0, HIST_MAX)));
    } catch {
      /* storage unavailable or quota exceeded — history just won't persist */
    }
  }, [history]);

  const toast = useCallback((kind: Toast["kind"], text: string) => {
    const id = toastSeq++;
    setToasts((t) => [...t, { id, kind, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const openTab = useCallback((kind: TabKind, title: string, payload?: string, routineSource?: Tab["routineSource"], objectType?: string, targetConnectionId?: string) => {
    const fullAccess = accessRole === "Administrator" || accessRole === "Developer";
    const viewerTabs: TabKind[] = ["worksheet", "data", "object", "history", "deps", "versions"];
    const allowed = kind === "ai" || kind === "text" || kind === "text-compare" || fullAccess || (accessRole === "Viewer" ? viewerTabs.includes(kind) : kind === "data");
    if (!allowed) {
      toast("warning", accessRole === "Analyst" ? "Analyst access is limited to table data" : "Your role does not have access to this feature");
      return;
    }
    const activeConnection = connectionSelection.current.connectionId;
    const connectionId = kind === "run" || (kind === "object" && objectType) ? targetConnectionId ?? activeConnection : undefined;
    const existing = kind === "text" ? undefined : tabsRef.current.find(t =>
      t.kind === kind && t.payload === payload && (!objectType || objectTabType(t) === objectType) &&
      (!connectionId || (t.connectionId ?? activeConnection) === connectionId));
    if (existing) {
      if (routineSource || connectionId && !existing.connectionId) {
        setTabs(previous => previous.map(tab => tab.id === existing.id
          ? { ...tab, ...(routineSource && { routineSource }), ...(connectionId && { connectionId }) } : tab));
      }
      setActiveTabId(existing.id);
      return;
    }
    const id = `t${tabSeq++}`;
    setTabs(prev => [...prev, {
      id, kind, title, payload, ...(routineSource && { routineSource }), ...(objectType && { objectType }),
      ...(kind === "worksheet" ? { connectionId: activeConnection } : connectionId ? { connectionId } : {}),
    }]);
    setActiveTabId(id);
  }, [accessRole, toast]);

  const doCloseTab = useCallback((id: string) => {
    const closing = tabsRef.current.find((x) => x.id === id);
    if (closing?.kind === "data" && closing.payload) discardDataPreview(closing.payload);
    if (closing?.kind === "worksheet") forgetWorksheetFolds(id);
    setWorksheetSql((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    const without = <T,>(previous: Record<string, T>) => {
      const next = { ...previous };
      delete next[id];
      return next;
    };
    setWorksheetFindById(without);
    setResults(without);
    setPlans(without);
    setPlanVisibles(without);
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      if (next.length === 0) {
        setActiveTabId("t1");
        return BASE_TABS.map(tab => ({ ...tab, connectionId: connectionSelection.current.connectionId }));
      }
      setActiveTabId((cur) => (cur === id ? next[Math.max(0, idx - 1)].id : cur));
      return next;
    });
  }, []);

  const closeTab = useCallback(
    (id: string) => {
      const t = tabsRef.current.find((x) => x.id === id);
      if (t?.dirty) {
        setConfirm({
          title: `Close ${t.title}?`,
          body: t.kind === "text" ? "This document has unsaved changes. Closing it discards those changes." : "This tab has edits that were not compiled. Closing it discards those changes.",
          confirmLabel: "Discard & close",
          danger: true,
          onConfirm: () => {
            if (t.kind === "object" && t.payload) discardEditsFor(objectEditIdentity(t.payload, t.objectType), t.connectionId);
            if (t.kind === "tabledesign" && t.payload) discardTableBuffer(t.payload);
            doCloseTab(id);
          },
        });
        return;
      }
      doCloseTab(id);
    },
    [doCloseTab]
  );

  const setTabDirty = useCallback((id: string, dirty: boolean) => {
    setTabs((prev) =>
      prev.some((t) => t.id === id && (t.dirty ?? false) !== dirty)
        ? prev.map((t) => (t.id === id ? { ...t, dirty } : t))
        : prev
    );
  }, []);

  const bumpSchema = useCallback(() => setSchemaBump((b) => b + 1), []);
  const refreshGroups = useCallback((labels: string[]) => {
    if (!labels.length) return;
    setGroupRefresh((g) => ({ labels, seq: g.seq + 1 }));
  }, []);

  const connectionStatusRequests = useRef(new ConnectionStatusRequests());
  const captureConnectionStatus = useCallback((id: string) => connectionStatusRequests.current.capture(id), []);
  const invalidateConnectionStatus = useCallback((id: string) => {
    connectionStatusRequests.current.invalidate(id);
    if (explainRequest.current?.connId === id) {
      explainRequest.current = null;
      setPlanLoading(false);
    }
  }, []);

  const setConnStatus = useCallback((id: string, status: Connection["status"], lastError?: string) => {
    setConnections((prev) =>
      prev.some((c) => c.id === id && (c.status !== status || c.lastError !== lastError))
        ? prev.map((c) => (c.id === id ? { ...c, status, lastError } : c))
        : prev
    );
  }, []);

  const reportConnectionError = useCallback((id: string, message: string) => {
    if (isConnectionFailure(message)) setConnStatus(id, "error", message);
  }, [setConnStatus]);

  const pushHistory = useCallback((statement: string, durationMs: number, rows: number, ok: boolean) => {
    const entry: HistoryEntry = {
      // timestamp + counter keeps ids unique across reloads (persisted ids could otherwise collide)
      id: `h${Date.now().toString(36)}${(histSeq++).toString(36)}`,
      sql: statement.trim(),
      ranAt: new Date().toISOString().slice(0, 10) + " " + new Date().toTimeString().slice(0, 5),
      durationMs,
      rows,
      status: ok ? "ok" : "error",
      favorite: false,
      tags: [],
    };
    setHistory((h) => [entry, ...h].slice(0, HIST_MAX));
  }, []);

  const getTransactionId = useCallback((id: string) => transactionsRef.current[id], []);
  const isAutoCommit = useCallback((id: string) => autoCommitEnabledRef.current[id] === true, []);
  const changeTableRow = useCallback(async (id: string, request: RowChangeRequest, confirmed = false) => {
    if (worksheetBusy.current) throw new Error('Wait for the current transaction operation to finish.');
    const isCurrent = captureConnectionStatus(id);
    worksheetBusy.current = true; setTransactionBusy(true);
    try {
      let token = transactionsRef.current[id];
      if (!token && !autoCommitEnabledRef.current[id]) {
        const session = await api.startWorksheetSession(id);
        if (!isCurrent()) throw new Error('Connection changed while opening the worksheet session.');
        token = session.transactionId;
        transactionsRef.current = { ...transactionsRef.current, [id]: token };
        setTransactions(current => ({ ...current, [id]: session.transactionId }));
        setConnStatus(id, 'connected');
      }
      // Refuse older API processes that ignore transaction tokens before sending a write.
      if (token) await api.tableRows(id, request.table, token);
      if (!isCurrent()) throw new Error('Connection changed before the table update.');
      return await api.changeTableRow(id, request, confirmed, token);
    } catch (error) {
      if (isCurrent()) reportConnectionError(id, (error as Error).message);
      throw error;
    } finally { worksheetBusy.current = false; setTransactionBusy(false); }
  }, [setConnStatus, captureConnectionStatus, reportConnectionError]);

  const finishTransaction = useCallback(async (action: 'COMMIT' | 'ROLLBACK', close = false, id = activeConnRef.current?.id) => {
    if (!id || worksheetBusy.current) return;
    const token = transactionsRef.current[id];
    if (!token) { toast('info', 'No worksheet transaction has started yet.'); return; }
    const isCurrent = captureConnectionStatus(id);
    worksheetBusy.current = true; setTransactionBusy(true);
    try {
      const res = await api.query(id, action, true, token, close);
      if (!isCurrent()) return;
      if (res.error) {
        if (close && res.error.code === 'TRANSACTION-EXPIRED') {
          setTransactions(current => { const next = { ...current }; delete next[id]; return next; });
          setAutoCommitEnabled(current => ({ ...current, [id]: true }));
        }
        throw new Error(res.error.message);
      }
      if (close) {
        setTransactions(current => { const next = { ...current }; delete next[id]; return next; });
        setAutoCommitEnabled(current => ({ ...current, [id]: true }));
      }
      toast('success', `${action === 'COMMIT' ? 'Committed' : 'Rolled back'} worksheet transaction${close ? ' · Auto-commit on' : ''}`);
      setSchemaBump(b => b + 1);
    } catch (e) {
      if (isCurrent()) reportConnectionError(id, (e as Error).message);
      toast('error', (e as Error).message);
    }
    finally { worksheetBusy.current = false; setTransactionBusy(false); }
  }, [toast, captureConnectionStatus, reportConnectionError]);

  const toggleAutoCommit = useCallback(async () => {
    const conn = activeConnRef.current;
    if (!conn?.live || worksheetBusy.current) return;
    if (transactionsRef.current[conn.id]) {
      setConfirm({ title: 'Turn auto-commit on?', body: `This commits pending worksheet changes on "${conn.name}" and closes the manual session. To discard changes, cancel and use Rollback first.`, confirmLabel: 'Commit and turn on', onConfirm: () => { void finishTransaction('COMMIT', true, conn.id); } });
      return;
    }
    if (!autoCommitEnabledRef.current[conn.id]) {
      setAutoCommitEnabled(current => ({ ...current, [conn.id]: true }));
      toast('info', 'Auto-commit on for this worksheet connection.');
      return;
    }
    const isCurrent = captureConnectionStatus(conn.id);
    worksheetBusy.current = true; setTransactionBusy(true);
    try {
      const res = await api.startWorksheetSession(conn.id);
      if (!isCurrent()) return;
      setTransactions(current => ({ ...current, [conn.id]: res.transactionId }));
      setAutoCommitEnabled(current => ({ ...current, [conn.id]: false }));
      setConnStatus(conn.id, 'connected');
      toast('info', 'Auto-commit off for this worksheet connection. Use Commit or Rollback.');
    } catch (e) {
      if (isCurrent()) reportConnectionError(conn.id, (e as Error).message);
      toast('error', (e as Error).message);
    }
    finally { worksheetBusy.current = false; setTransactionBusy(false); }
  }, [toast, finishTransaction, setConnStatus, captureConnectionStatus, reportConnectionError]);

  const reallyRun = useCallback(
    (statement: string, conn = activeConnRef.current, transactionId = transactionsRef.current[conn?.id ?? ''], remaining: string[] = [], previousOutput: string[] = [], previousTruncated = false, wsId = worksheetIdRef.current) => {
      if (worksheetBusy.current) return;
      const setResult = (value: ResultSet | null) => setResultFor(wsId, value);
      // every connection is live now — nothing selected means nothing to run against
      if (!conn?.live) {
        setResult({
          columns: [], rows: [], durationMs: 0, rowsReturned: 0, statement,
          error: {
            message: "No live connection selected — create or select a connection in the sidebar first.",
            line: 1,
            code: "NO-CONNECTION",
          },
        });
        toast("warning", "No connection selected");
        return;
      }
      const isCurrent = captureConnectionStatus(conn.id);
      worksheetBusy.current = true;
      setRunning(true);
      setPlanVisibles((p) => ({ ...p, [wsId]: false }));
      let continueScript = false;
      let scriptOutput = previousOutput;
      let outputTruncated = previousTruncated;
      (async () => {
        if (!transactionId && !autoCommitEnabledRef.current[conn.id] && !conn.readOnly && ['Administrator', 'Developer'].includes(accessRole)) {
          const session = await api.startWorksheetSession(conn.id);
          if (!isCurrent()) throw new Error('Connection changed while opening the worksheet session.');
          transactionId = session.transactionId;
          transactionsRef.current = { ...transactionsRef.current, [conn.id]: transactionId };
          setTransactions(current => ({ ...current, [conn.id]: session.transactionId }));
        }
        // Running a worksheet explicitly authorizes its statements, including writes.
        return api.query(conn.id, statement, true, transactionId);
      })()
        .then((res) => {
          if (!isCurrent()) return;
          const combinedOutput = [...previousOutput, ...(res.dbmsOutput ?? [])];
          scriptOutput = combinedOutput.slice(0, 1000);
          outputTruncated = previousTruncated || !!res.dbmsOutputTruncated || combinedOutput.length > 1000;
          setResult({ ...res, statement, dbmsOutput: scriptOutput, dbmsOutputTruncated: outputTruncated });
          if (!res.error) setConnStatus(conn.id, "connected");
          else reportConnectionError(conn.id, res.error.message);
          pushHistory(statement, res.durationMs, res.rowsReturned, !res.error);
          if (res.error) toast("error", `${res.error.code}: execution failed`);
          else {
            continueScript = isCurrent();
            toast(
              "success",
              `${res.rowsReturned} row(s) in ${res.durationMs} ms${res.truncated ? " (showing first 1,000)" : ""}`
            );
            // DDL changes the catalog — nudge the explorer to refetch the schema
            if (/^\s*(create|drop|alter|truncate|rename|flashback|purge|grant|revoke)\b/i.test(statement)) {
              setSchemaBump((b) => b + 1);
            }
            // the backend auto-versions code objects — surface what it recorded
            const v = res.versioned;
            if (v) {
              if (v.action === "UNCHANGED") toast("info", `${v.type} ${v.name} unchanged — still v${v.version}`);
              else if (v.action === "DROP") toast("info", `${v.type} ${v.name} dropped — logged in change history`);
              else toast("info", `${v.type} ${v.name} saved as v${v.version} in version history`);
            }
          }
        })
        .catch((err: Error) => {
          if (!isCurrent()) return;
          reportConnectionError(conn.id, err.message);
          setResult({
            columns: [], rows: [], durationMs: 0, rowsReturned: 0, statement,
            error: { message: err.message, line: 1, code: "BACKEND" },
          });
          toast("error", err.message);
        })
        .finally(() => {
          worksheetBusy.current = false;
          setRunning(false);
          if (continueScript && isCurrent() && remaining.length) reallyRun(remaining[0], conn, transactionId, remaining.slice(1), scriptOutput, outputTruncated, wsId);
        });
    },
    [accessRole, toast, pushHistory, setConnStatus, reportConnectionError, captureConnectionStatus, setResultFor]
  );

  const runSql = useCallback(
    (override?: string) => {
      let statements = override === undefined ? [] : [override];
      if (override === undefined) {
        const selection = sqlSelection.current.source === sqlRef.current ? sqlSelection.current : { start: 0, end: 0 };
        try { statements = worksheetStatements(sqlRef.current, selection.start, selection.end); }
        catch (error) { toast("warning", (error as Error).message); return; }
      }
      const outputEnabled = statements.some(isServerOutputOn);
      const clientDirectives = statements.filter(isWorksheetClientDirective);
      statements = statements.filter(item => !isWorksheetClientDirective(item));
      if (outputEnabled) toast("info", "DBMS_OUTPUT enabled — messages appear in the DBMS Output tab");
      if (clientDirectives.length && statements.length === 0) {
        if (!outputEnabled) toast("info", "Script comments and display settings processed locally. Worksheet variable substitution is disabled.");
        return;
      }
      const statement = statements[0] ?? "";
      if (!statement.trim()) { toast("info", "Place the cursor inside a statement to run it."); return; }
      if (accessRole === "Analyst") {
        toast("warning", "Analyst access is limited to table data");
        return;
      }
      if (accessRole === "Viewer" && statements.some(item => !isReadOnlySql(item))) {
        toast("warning", "Viewer access is read-only — only SELECT statements can run");
        return;
      }
      // read-only connection: block writes before they go anywhere (the backend enforces
      // this too — this is just instant feedback with no round trip)
      if (statements.some(item => !isReadOnlySql(item)) && activeConnRef.current?.readOnly) {
        const d = destructiveCheck(statement);
        setResultFor(worksheetIdRef.current, {
          columns: [], rows: [], durationMs: 0, rowsReturned: 0, statement,
          error: {
            message: `This connection is read-only — ${d ? `${d.verb} on ${d.target}` : "this statement"} was blocked. Edit the connection to disable read-only mode if you need to make changes.`,
            line: 1,
            code: "READ-ONLY",
          },
        });
        toast("warning", `Blocked: "${activeConnRef.current.name}" is read-only`);
        return;
      }
      reallyRun(statement, activeConnRef.current, undefined, statements.slice(1));
    },
    [accessRole, reallyRun, toast, setResultFor]
  );

  const doFormat = useCallback(() => {
    setSql((s) => formatSql(s));
    toast("info", "SQL formatted");
  }, [toast]);

  const runExplain = useCallback(() => {
    const conn = activeConnRef.current;
    const wsId = worksheetIdRef.current;
    const setPlan = (value: ExplainResult | null) => setPlanFor(wsId, value);
    let statement: string;
    const selection = sqlSelection.current.source === sqlRef.current ? sqlSelection.current : { start: 0, end: 0 };
    try { statement = worksheetStatement(sqlRef.current, selection.start, selection.end); }
    catch (error) { toast("warning", (error as Error).message); return; }
    if (!statement) return;
    if (!conn?.live) {
      setPlan({
        engine: "oracle", plan: null, totalCost: 0,
        error: { message: "No live connection selected — create or select a connection in the sidebar first.", code: "NO-CONNECTION", line: 1 },
      });
      toast("warning", "No connection selected");
      return;
    }
    if (!statement) {
      setPlan({ engine: "oracle", plan: null, totalCost: 0, error: { message: "Nothing to explain — the worksheet is empty.", code: "DF-0001", line: 1 } });
      return;
    }
    const isConnectionCurrent = captureConnectionStatus(conn.id);
    const request = { connId: conn.id };
    explainRequest.current = request;
    const isCurrent = () => isConnectionCurrent() && explainRequest.current === request;
    setPlanLoading(true);
    api
      .explain(conn.id, statement)
      .then((res) => {
        if (!isCurrent()) return;
        setPlan(res);
        if (!res.error) setConnStatus(conn.id, "connected");
        else reportConnectionError(conn.id, res.error.message);
        if (res.error) toast("error", `${res.error.code}: could not build plan`);
      })
      .catch((err: Error) => {
        if (!isCurrent()) return;
        reportConnectionError(conn.id, err.message);
        setPlan({ engine: "oracle", plan: null, totalCost: 0, error: { message: err.message, code: "BACKEND", line: 1 } });
        toast("error", "Backend unreachable — is the API server running?");
      })
      .finally(() => {
        if (!isCurrent()) return;
        explainRequest.current = null;
        setPlanLoading(false);
      });
  }, [toast, setConnStatus, reportConnectionError, captureConnectionStatus, setPlanFor]);

  const openSqlWorksheet = useCallback((nextSql: string, title: string, targetConnectionId?: string, fileName?: string) => {
    if (!["Administrator", "Developer", "Viewer"].includes(accessRole)) {
      throw new Error("Your role does not have access to worksheets.");
    }
    const id = `t${tabSeq++}`;
    setWorksheetSql((previous) => ({ ...previous, [id]: nextSql }));
    setTabs((previous) => [...previous, { id, kind: "worksheet", title, connectionId: targetConnectionId ?? connectionSelection.current.connectionId, worksheetFileName: fileName }]);
    setActiveTabId(id);
  }, [accessRole]);

  const insertSql = useCallback(
    (nextSql: string) => {
      const target = tabs.find((tab) => tab.kind === "worksheet");
      if (target) {
        setWorksheetSql((previous) => ({ ...previous, [target.id]: nextSql }));
        setActiveTabId(target.id);
      }
      toast("info", "SQL inserted into worksheet — review before running");
    },
    [tabs, toast]
  );

  const addConnection = useCallback(
    (c: Connection) => {
      setConnections((prev) => [...prev, c]);
      setActiveConnId(c.id); // a freshly created connection becomes the active one
      toast("success", `Connection "${c.name}" saved`);
    },
    [toast]
  );

  const updateConnection = useCallback(
    (c: Connection) => {
      invalidateConnectionStatus(c.id);
      // the backend recycled the pools on PUT, so the connection is closed again
      setConnections((prev) => prev.map((x) => (x.id === c.id ? { ...c, status: "idle" } : x)));
      setSchemaBump((b) => b + 1); // cached schemas may point at the old target
      toast("success", `Connection "${c.name}" updated — connect again to browse it`);
    },
    [toast, invalidateConnectionStatus]
  );

  const removeConnection = useCallback(
    (id: string) => {
      invalidateConnectionStatus(id);
      setConnections((prev) => {
        const conn = prev.find((c) => c.id === id);
        if (conn?.live) api.remove(id).catch(() => {}); // backend forgets the credentials too
        const next = prev.filter((c) => c.id !== id);
        setActiveConnId((cur) => (cur === id ? next[0]?.id ?? "" : cur));
        return next;
      });
      toast("info", "Connection removed");
    },
    [toast, invalidateConnectionStatus]
  );

  // "idle" is what the sidebar reads as disconnected: the pool is closed and the
  // schema tree stops browsing until the connection is opened again.
  const disconnectConn = useCallback(
    async (id: string) => {
      const conn = connectionsRef.current.find((c) => c.id === id);
      if (!conn?.live) return;
      invalidateConnectionStatus(id);
      const isCurrent = captureConnectionStatus(id);
      try {
        const r = await api.disconnect(id);
        if (!isCurrent()) return;
        setTransactions(current => { const next = { ...current }; delete next[id]; return next; });
        setConnStatus(id, "idle");
        setSchemaBump((b) => b + 1); // drop the cached catalog of the closed session
        toast("info", r.wasOpen ? `"${conn.name}" disconnected` : `"${conn.name}" had no open session`);
      } catch (e) {
        toast("error", `Could not disconnect "${conn.name}": ${(e as Error).message}`);
      }
    },
    [setConnStatus, toast, invalidateConnectionStatus, captureConnectionStatus]
  );

  // One pass over every open connection, with a single summary toast: disconnecting
  // eight of them one by one would otherwise stack eight toasts on top of each other.
  const disconnectAll = useCallback(async () => {
    const open = connectionsRef.current.filter((c) => c.live && c.status !== "idle");
    if (!open.length) {
      toast("info", "No connected connections to disconnect");
      return;
    }
    const failures = await Promise.all(
      open.map(async (c) => {
        invalidateConnectionStatus(c.id);
        const isCurrent = captureConnectionStatus(c.id);
        try {
          await api.disconnect(c.id);
          if (!isCurrent()) return null;
          setTransactions(current => { const next = { ...current }; delete next[c.id]; return next; });
          setConnStatus(c.id, "idle");
          return null;
        } catch (e) {
          return `"${c.name}": ${(e as Error).message}`;
        }
      })
    );
    setSchemaBump((b) => b + 1); // drop the cached catalogs of the closed sessions
    const failed = failures.filter((f): f is string => f !== null);
    const closed = open.length - failed.length;
    if (failed.length) toast("error", `Disconnected ${closed} of ${open.length} — ${failed.join("; ")}`);
    else toast("info", `Disconnected ${closed} connection${closed === 1 ? "" : "s"}`);
  }, [setConnStatus, toast, invalidateConnectionStatus, captureConnectionStatus]);

  const reconnectConn = useCallback(
    async (id: string) => {
      const conn = connectionsRef.current.find((c) => c.id === id);
      if (!conn?.live) return;
      invalidateConnectionStatus(id);
      const isCurrent = captureConnectionStatus(id);
      toast("info", `Connecting to "${conn.name}"…`);
      try {
        const r = await api.reconnect(id);
        if (!isCurrent()) return;
        setTransactions(current => { const next = { ...current }; delete next[id]; return next; });
        if (!r.ok) {
          setConnStatus(id, "error", r.error);
          toast("error", `${conn.name}: ${r.error}`);
          return;
        }
        setConnStatus(id, "connected");
        setActiveConnId(id); // reconnecting is also how you connect — focus it
        setSchemaBump((b) => b + 1); // invalidate the catalog; Explorer loads it on request
        toast("success", `"${conn.name}" connected — ${r.version} (${r.ms} ms)`);
      } catch (e) {
        if (isCurrent()) setConnStatus(id, "error", (e as Error).message);
        toast("error", `Could not reconnect "${conn.name}": ${(e as Error).message}`);
      }
    },
    [setConnStatus, toast, invalidateConnectionStatus, captureConnectionStatus]
  );

  const toggleFavorite = useCallback((id: string) => {
    setHistory((h) => h.map((e) => (e.id === id ? { ...e, favorite: !e.favorite } : e)));
  }, []);

  const clearHistory = useCallback(() => {
    setHistory((h) => {
      // keep favorites — they are the user's saved queries, not just a log
      const kept = h.filter((e) => e.favorite);
      toast("info", kept.length ? `History cleared — ${kept.length} favorite(s) kept` : "Query history cleared");
      return kept;
    });
  }, [toast]);

  const value = useMemo<Store>(
    () => ({
      accessRole,
      session,
      refreshSession,
      theme,
      toggleTheme: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
      sidebarOpen,
      toggleSidebar: () => setSidebarOpen((v) => !v),
      connections,
      addConnection,
      updateConnection,
      reportConnectionError,
      captureConnectionStatus,
      removeConnection,
      disconnectConn,
      disconnectAll,
      reconnectConn,
      editingConn,
      setEditingConn,
      activeConnId,
      recentConnectionIds,
      setActiveConnId,
      reopenWorksheets,
      setReopenWorksheets,
      worksheetMenuFontSize,
      setWorksheetMenuFontSize,
      appFontSize,
      setAppFontSize,
      worksheetSaveError,
      tabs,
      activeTabId,
      openTab,
      closeTab,
      setActiveTabId,
      setTabDirty,
      bumpSchema,
      refreshGroups,
      groupRefresh,
      sql,
      setSql,
      worksheetFind,
      setWorksheetFind,
      running,
      autoCommit,
      transactionBusy,
      toggleAutoCommit,
      finishTransaction,
      getTransactionId,
      isAutoCommit,
      changeTableRow,
      result,
      setSqlSelection,
      runSql,
      doFormat,
      planVisible,
      setPlanVisible,
      plan,
      planLoading,
      runExplain,
      schemaBump,
      history,
      toggleFavorite,
      clearHistory,
      insertSql,
      openSqlWorksheet,
      toasts,
      toast,
      dismissToast,
      confirm,
      askConfirm: setConfirm,
      closeConfirm: () => setConfirm(null),
      wizardOpen,
      setWizardOpen,
      importOpen,
      setImportOpen,
      exportConnsOpen,
      setExportConnsOpen,
      importConnsOpen,
      setImportConnsOpen,
      refreshConnections,
      selectedObject,
      setSelectedObject,
      editDataRequest,
      setEditDataRequest,
    }),
    [recentConnectionIds, appFontSize, setAppFontSize, reopenWorksheets, worksheetMenuFontSize, setWorksheetMenuFontSize, worksheetSaveError, getTransactionId, isAutoCommit, changeTableRow, autoCommit, transactionBusy, toggleAutoCommit, finishTransaction, accessRole, session, refreshSession, theme, sidebarOpen, connections, addConnection, updateConnection, reportConnectionError, captureConnectionStatus, removeConnection, disconnectConn, disconnectAll, reconnectConn, editingConn, activeConnId, tabs, activeTabId, openTab, closeTab, setTabDirty, bumpSchema, refreshGroups, groupRefresh, sql, worksheetFind, setWorksheetFind, running, result, runSql, doFormat, planVisible, plan, planLoading, runExplain, schemaBump, history, toggleFavorite, clearHistory, insertSql, openSqlWorksheet, toasts, toast, dismissToast, confirm, wizardOpen, importOpen, exportConnsOpen, importConnsOpen, refreshConnections, selectedObject, editDataRequest]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStudio(): Store {
  const s = useContext(Ctx);
  if (!s) throw new Error("useStudio outside provider");
  return s;
}

/** A retained tool keeps its last visible context while another tab is active. */
export function StudioSnapshot({ value, children }: { value: Store; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
