export type Engine = "oracle";

/** The administrative privilege a connection connects with. See `CONNECTION_ROLES` in utils/api. */
export type ConnectionRole = "default" | "SYSDBA" | "SYSOPER" | "SYSBACKUP" | "SYSDG" | "SYSKM" | "SYSASM";

/** Workspace permissions. Authentication can supply this role in a production deployment. */
export type AccessRole = "Administrator" | "Developer" | "Analyst" | "Viewer";

export interface Connection {
  id: string;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  user: string;
  status: "connected" | "idle" | "error";
  /** why the last connect attempt failed (only while status is "error") */
  lastError?: string;
  color: string;
  /** true = real database reached through the local backend (passwords stay server-side) */
  live?: boolean;
  /** Oracle service name; in wallet mode, the tnsnames.ora alias the connection uses */
  database?: string;
  /** only read statements allowed (enforced by the backend for live connections) */
  readOnly?: boolean;
  /** the Oracle privilege sessions are opened with — SQL Developer's "Role" ("default" = none) */
  role?: ConnectionRole;
  /** "wallet" = mutual TLS to Oracle Cloud through an uploaded wallet, not a typed host */
  authMode?: "basic" | "wallet";
  /** wallet mode: the wallet on the backend this connection reads its endpoint from */
  walletId?: string;
}

export type ObjectKind =
  | "table"
  | "view"
  | "procedure"
  | "function"
  | "package"
  | "trigger"
  | "sequence"
  | "user";

export interface ColumnDef {
  name: string;
  type: string;
  nullable: boolean;
  pk?: boolean;
  fk?: string; // "TABLE.COLUMN"
  default?: string;
  comment?: string;
}

export interface TableDef {
  name: string;
  kind: ObjectKind;
  columns: ColumnDef[];
  rowCount: number;
  comment?: string;
  ddl?: string;
}

export type CellValue = string | number | null;

export interface ResultSet {
  resultKind?: "describe";
  dbmsOutput?: string[];
  dbmsOutputTruncated?: boolean;
  columns: string[];
  rows: CellValue[][];
  durationMs: number;
  rowsReturned: number;
  error?: { message: string; line: number; code: string; helpUrl?: string } | null;
  statement: string;
  /** the server capped the rows it sent back — the grid labels it permanently */
  truncated?: boolean;
}


export interface HistoryEntry {
  id: string;
  sql: string;
  ranAt: string;
  durationMs: number;
  rows: number;
  status: "ok" | "error";
  favorite: boolean;
  tags: string[];
}

export type TabKind =
  | "ai"
  | "worksheet"
  | "text"
  | "text-compare"
  | "data"
  | "object"
  | "run"
  | "tabledesign"
  | "erd"
  | "history"
  | "perf"
  | "migration"
  | "compare"
  | "dba"
  | "dbamanager"
  | "sessions"
  | "deps"
  | "versions"
  | "compile"
  | "joblog"
  | "admin"
  | "repository";

export interface Tab {
  id: string;
  kind: TabKind;
  title: string;
  payload?: string; // e.g. table name for data/object tabs
  objectType?: string; // Dictionary type for an unqualified Object Editor payload.
  routineSource?: { member: string }; // One request to reveal a member in the object editor.
  connectionId?: string; // Connection for a worksheet, object editor or routine runner.
  worksheetFileName?: string; // File name used when a SQL worksheet was opened from disk.
  dirty?: boolean;
}

export interface Toast {
  id: number;
  kind: "success" | "error" | "warning" | "info";
  text: string;
}

export interface MenuItem {
  label?: string;
  icon?: string;
  danger?: boolean;
  divider?: boolean;
  action?: () => void;
}
