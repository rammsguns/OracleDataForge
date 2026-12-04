import { registerConnectionPasswordRoute } from "./connectionPassword.ts";
import { ownedObjectSource, resolveObjectReference, resolveRoutineReference, visibleOwnedObjectSource } from "./ownedObjectSource.ts";
import { mapObjectProperties, mapTableStatistics, withObjectDetails, type ObjectProperties } from "./objectProperties.ts";
import { readDeploymentTablespaces } from './deploymentTablespaces.ts';
import { readPerformanceResources, type ResourceReport } from "./performanceResources.ts";
import { readDbaInsights } from "./dbaInsights.ts";
import express from "express";
import { PackageCollaboration, assertPackageUnchanged } from "./packageCollaboration.ts";
import { describeTarget, describeRows } from './worksheetDescribe.ts';
import { copyTableRows, CopyStoppedError, copyFilterError, parseCopyTableFilters, countCopyRows, lobCopyTables, enabledCopyTriggers, validateCopyCounts, nonEmptyCopyTables, readTableDependencies, parseCopyRowLimit, parseCopyTableRowLimits, parseCopyTotalLimit, truncateBlocker, truncateCopyTables } from './tableDataCopy.ts';
import { copyRowLimitFor, limitedCopyCount, tableDataSelection, TABLE_COPY_MAX_ROWS, TABLE_COPY_MAX_TABLES } from '../src/utils/tableDataDependencies.ts';
import { createCopyProgress, type CopyProgress } from '../src/utils/tableDataProgress.ts';
import { WorksheetSessions } from "./worksheetSessions.ts";
import { readDbmsOutput, withDbmsOutput, type DbmsOutput } from "./dbmsOutput.ts";
import { appendDbaAudit, readDbaAudit } from "./dbaAudit.ts";
import { storageChangeSql, type StorageChange } from "../src/utils/dbaSql.ts";
import { selectManagementQueries } from "./dbaManagement.ts";
import { AiConnectionAccess, AiConnectionUnavailable } from "./ai/connectionAccess.ts";
import { registerAiRoutes } from "./ai/routes.ts";
import { globalSessionsSql, localSessionsSql, globalConnectInfoSql, localConnectInfoSql, killSessionSql, sessionIdentifier, sessionResourcesSql, sessionResourceStats } from "./oracleSessions.ts";
import { closeOraPool, getOraPool, setOraSessionModule, testOracleConnection } from "./oracleConnection.ts";
import compression from "compression";
import { AuthConcurrency } from "./authConcurrency.ts";
import { loadUserStore, type Role, type StoredUser } from "./userStore.ts";
import fs from "node:fs";
import path from "node:path";
import { isIPv4, isIPv6 } from "node:net";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  decryptExport,
  encryptExport,
  EXPORT_MIN_PASSPHRASE,
} from "./connectionExport.ts";
import { parseSqlDeveloperExport } from "./sqlDeveloperImport.ts";
import {
  extractWallet,
  parseTnsNames,
  walletNeedsPassword,
  WALLET_KEPT_FILES,
  WALLET_ZIP_MAX_BYTES,
  type WalletFiles,
  type WalletService,
} from "./oracleWallet.ts";
import { effectiveRole, normalizeRole, oraPrivilege, type ConnectionRole } from "./connectionRole.ts";
import {
  ALL_COPY_KINDS,
  copyBaseKinds,
  copyBaseLabel,
  copyCountLabel,
  copyKindSpec,
  copyMetadataType,
  copyStatusTypes,
  copyInternalError,
  copyJobDdl,
  copyConnectionLost,
  copyStatements,
  copyTransforms,
  dropStatement,
  normalizeKind,
  normalizeNames,
  OBJECT_COPY_KINDS,
  retargetSchema,
  type CopyKind,
} from "./objectCopy.ts";
import oracledb from "oracledb";
import { compareCatalog, compareCatalogTypes, readCatalogTypes, compareSchema, compareSchemaObjects } from "./schemaCompare.ts";
import { buildPackageInstall, expandPackageSelection, dependencyOrder, packageMetadataTimeout } from "./packageInstall.ts";
import type { SchemaCompareRequest } from "../src/utils/schemaCompare.ts";
import { readRoutineCursor, type RoutineCursor } from "./routineCursor.ts";
import { ROUTINE_CURSOR_DEFAULT_ROWS, ROUTINE_CURSOR_MAX_ROWS } from "../src/utils/routineCursorLimits.ts";

oracledb.fetchAsString = [oracledb.CLOB];
// Thin mode sends this as V$SESSION.PROGRAM for every pool and standalone session.
const appVersion = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
oracledb.program = `OracleDataForge/${appVersion}`;

// node-oracledb exposes Lob at runtime, while the matching DefinitelyTyped
// release models it only as an interface.
const OraLob = (oracledb as unknown as {
  Lob: abstract new (...args: never[]) => oracledb.Lob;
}).Lob;

const PORT = Number(process.env.PORT ?? 3001);
const MAX_ROWS = 1000;
const HOST = process.env.HOST || "127.0.0.1";
const IS_LOOPBACK = HOST === "127.0.0.1" || HOST === "::1" || HOST === "localhost";
const AUTH_TOKEN = process.env.DATAFORGE_AUTH_TOKEN ?? "";
/** Fine-grained token with Contents: Read and write permission for the configured repository. Never sent to the browser. */
const GITHUB_TOKEN = process.env.GITHUB_TOKEN ?? "";
/**
 * The one repository GITHUB_TOKEN may write to, "owner/repo" — required whenever the token
 * is set. Without this, any Developer or Administrator could point a sync at any repository
 * the token can reach, since `repositoryUrl` in the request body is otherwise just user
 * input. The client's repository field becomes a display value once this is set: the server
 * refuses any sync whose target doesn't match, rather than trusting what the request claims.
 */
const GITHUB_REPOSITORY = (() => {
  const raw = (process.env.GITHUB_REPOSITORY ?? "").trim();
  if (!raw) return null;
  const match = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new Error('GITHUB_REPOSITORY must be "owner/repo", e.g. rammsguns/PLSQL.');
  return { owner: match[1], repo: match[2] };
})();
/** Optional: also pin the branch. Unset allows any syntactically valid branch, so a
 *  workflow that syncs into feature branches keeps working without extra configuration. */
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH ?? "").trim() || null;
if (GITHUB_TOKEN && !GITHUB_REPOSITORY) {
  throw new Error(
    "GITHUB_REPOSITORY is required when GITHUB_TOKEN is set, as \"owner/repo\" — it pins which repository the token may write to."
  );
}
const CREDENTIALS_KEY = (() => {
  const encoded = process.env.DATAFORGE_ENCRYPTION_KEY;
  if (!encoded) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("DATAFORGE_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return key;
})();

/**
 * The names this server answers to, checked against every request's `Host` header.
 *
 * Loopback and the configured `HOST` are always in. Reaching the server by a DNS name —
 * behind a reverse proxy, or through an internal hostname — needs that name listed here,
 * comma-separated. An entry may carry a port to pin it; without one, any port matches, so
 * a TLS terminator on 443 and the Vite dev proxy both work unconfigured.
 */
const ALLOWED_HOSTS = new Set(
  ["localhost", "127.0.0.1", "::1", "[::1]", HOST.toLowerCase()]
    .concat(HOST.includes(":") ? [`[${HOST.toLowerCase()}]`] : [])
    .concat((process.env.DATAFORGE_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()))
    .filter(Boolean)
);

if (!IS_LOOPBACK && !AUTH_TOKEN) throw new Error("DATAFORGE_AUTH_TOKEN is required when HOST is not loopback.");
if (!IS_LOOPBACK && !CREDENTIALS_KEY) throw new Error("DATAFORGE_ENCRYPTION_KEY is required when HOST is not loopback.");

/**
 * How the network side of a connection is established.
 *
 * `basic`  host, port and service name, over plain TCP — a database you run yourself.
 * `wallet` an Oracle Cloud wallet: mutual TLS to Autonomous Database, where the endpoint
 *          comes from the `tnsnames.ora` inside the wallet rather than from the form. The
 *          database username and password are still required — the wallet secures the
 *          channel, it does not sign anyone in.
 */
type AuthMode = "basic" | "wallet";

interface ConnConfig {
  name: string;
  engine: "oracle";
  host: string;
  port: number;
  user: string;
  password: string;
  /** Oracle service name; in wallet mode, the tnsnames.ora alias (e.g. `dataforge_high`) */
  database: string;
  readOnly: boolean; // when true, only read statements are allowed through this connection
  authMode: AuthMode;
  /** the privilege every session on this connection is opened with; `default` for an ordinary one */
  role: ConnectionRole;
  /** wallet mode: which uploaded wallet under `data/wallets/` this connection uses */
  walletId?: string;
  /** wallet mode: the password the wallet's PEM key is encrypted with. A credential, so it
   *  is stored and exported exactly like the database password and never sent to a browser. */
  walletPassword?: string;
}

interface LiveConnection extends ConnConfig {
  id: string;
  /** Cached answer to "is the connected schema Oracle-maintained (SYS, SYSTEM, XDB…)?".
   *  It cannot change for a given user, and PUT replaces the entry, so caching is safe. */
  oracleMaintained?: boolean;
}

interface QueryOutcome extends Partial<DbmsOutput> {
  resultKind?: "describe";
  columns: string[];
  rows: (string | number | null)[][];
  rowsReturned: number;
  truncated?: boolean;
}

// Connection registry, persisted with AES-256-GCM when DATAFORGE_ENCRYPTION_KEY is set.
const registry = new Map<string, LiveConnection>();
const aiConnections = new AiConnectionAccess();
let seq = 1;

const DATA_DIR = path.resolve(import.meta.dirname, "../data");
const DATA_FILE = path.join(DATA_DIR, "connections.json");

type StoredConnection = ConnConfig & { id: string };
type EncryptedRegistry = { version: 2; iv: string; tag: string; data: string };

function decryptRegistry(raw: EncryptedRegistry): StoredConnection[] {
  if (!CREDENTIALS_KEY) throw new Error("DATAFORGE_ENCRYPTION_KEY is required to read saved connections.");
  const decipher = createDecipheriv("aes-256-gcm", CREDENTIALS_KEY, Buffer.from(raw.iv, "base64"));
  decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.data, "base64")), decipher.final()]).toString("utf8")) as StoredConnection[];
}

function encryptRegistry(arr: StoredConnection[]): EncryptedRegistry {
  if (!CREDENTIALS_KEY) throw new Error("DATAFORGE_ENCRYPTION_KEY is required to persist connections.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", CREDENTIALS_KEY, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(arr)), cipher.final()]);
  return { version: 2, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function loadRegistry() {
  try {
    const stored = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) as StoredConnection[] | EncryptedRegistry;
    if (Array.isArray(stored) && !IS_LOOPBACK) throw new Error("Plaintext connection storage is not allowed for LAN access. Configure DATAFORGE_ENCRYPTION_KEY and migrate the file.");
    const arr = Array.isArray(stored) ? stored : decryptRegistry(stored);
    // `authMode` and `role` postdate the first registry format. An entry saved before them is
    // a host/port connection with no privilege — spelled out here rather than left undefined,
    // so the identity checks that compare them (and therefore the stored-password rule) still
    // match, and so every reader sees a value of the type the field is declared to hold.
    for (const c of arr)
      if (c.engine === "oracle")
        registry.set(c.id, {
          ...c,
          authMode: c.authMode === "wallet" ? "wallet" : "basic",
          role: normalizeRole(c.role),
        });
    seq = arr.reduce((m, c) => Math.max(m, Number(c.id.replace(/\D/g, "")) || 0), 0) + 1;
    if (arr.length) console.log(`Restored ${arr.length} saved connection(s) from ${DATA_FILE}`);
  } catch {
    /* no saved file yet */
  }
}

/** set once the plaintext warning has been printed, so a busy session says it one time */
let warnedPlaintext = false;

/**
 * DATAFORGE_ENCRYPTION_KEY is optional on loopback, so the default local install writes
 * real passwords to disk in clear text. That is a deliberate convenience, but a silent
 * one: nothing in the UI or the log says it is happening. Say it out loud instead —
 * `data/` frequently sits inside a synced folder (OneDrive, Dropbox, iCloud) or a backup
 * set, which copies those credentials off the machine.
 */
function warnIfPlaintextCredentials() {
  if (CREDENTIALS_KEY || warnedPlaintext) return;
  warnedPlaintext = true;
  console.warn(
    `WARNING  Connection passwords are stored unencrypted in ${DATA_FILE}\n` +
      `         Set DATAFORGE_ENCRYPTION_KEY to encrypt them with AES-256-GCM, then save each\n` +
      `         connection once to rewrite the file. Generate a key with:\n` +
      `           openssl rand -base64 32\n` +
      `         Until then, keep data/ out of synced folders and backups.`
  );
}

function saveRegistry() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const arr = [...registry.values()];
    if (arr.length) warnIfPlaintextCredentials();
    fs.writeFileSync(DATA_FILE, CREDENTIALS_KEY ? JSON.stringify(encryptRegistry(arr), null, 2) : JSON.stringify(arr, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error("Could not persist connections:", e);
  }
}

loadRegistry();

/* ---------------- Oracle Cloud wallets --------------------------------------------------
 * An Autonomous Database wallet is a zip of files, and node-oracledb wants a directory to
 * read them from — so an uploaded wallet is unpacked into `data/wallets/<id>/` and the
 * connection stores only that id. The files themselves never go back to the browser: what a
 * wallet upload answers with is the list of services inside its tnsnames.ora.
 *
 * The PEM in there is a private key, so the directory is created 0700 and the files 0600,
 * the same treatment `data/connections.json` gets. Note that `DATAFORGE_ENCRYPTION_KEY`
 * encrypts the *registry*, not this: the wallet's own password (kept in the registry, and
 * therefore encrypted with everything else) is what stands between these files and use.
 */
const WALLET_DIR = path.join(DATA_DIR, "wallets");
/** `w<n>` — a directory name, so it is never anything a request can influence. */
let walletSeq = 1;

/** True when `id` is one this server issued — never a path, never caller-shaped. */
const isWalletId = (id: string) => /^w[0-9]+$/.test(id);

/**
 * The directory of one wallet. The id is re-checked here rather than only where requests
 * arrive, so the "never a path" rule holds for every caller — including the registry, whose
 * entries are read back from a file on disk.
 */
function walletPath(id: string): string {
  if (!isWalletId(id)) throw new Error(`Not a wallet id: ${id}`);
  return path.join(WALLET_DIR, id);
}

function nextWalletId(): string {
  // Survives a restart without extra state: existing directories set the floor.
  try {
    for (const name of fs.readdirSync(WALLET_DIR)) {
      const n = Number(name.replace(/\D/g, ""));
      if (Number.isFinite(n) && n >= walletSeq) walletSeq = n + 1;
    }
  } catch {
    /* no wallets yet */
  }
  return `w${walletSeq++}`;
}

/** Writes an unpacked wallet and returns the id a connection refers to it by. */
function storeWallet(files: WalletFiles): string {
  const id = nextWalletId();
  const dir = walletPath(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of WALLET_KEPT_FILES) {
    if (files[name]) fs.writeFileSync(path.join(dir, name), files[name], { mode: 0o600 });
  }
  return id;
}

/** The services in a stored wallet's tnsnames.ora, or null when the wallet is gone. */
function walletServices(id: string): WalletService[] | null {
  try {
    return parseTnsNames(fs.readFileSync(path.join(walletPath(id), "tnsnames.ora"), "utf8"));
  } catch {
    return null;
  }
}

/** Reads a stored wallet back, for putting it inside an encrypted connection export. */
function readWallet(id: string): WalletFiles | null {
  const files: WalletFiles = {};
  for (const name of WALLET_KEPT_FILES) {
    try {
      files[name] = fs.readFileSync(path.join(walletPath(id), name), "utf8");
    } catch {
      return null;
    }
  }
  return files;
}

/** How long a freshly uploaded wallet is left alone even with nothing pointing at it. */
const WALLET_GRACE_MS = 60 * 60 * 1000;

/**
 * Deletes wallet directories no saved connection points at any more.
 *
 * Called after every registry change rather than at the moment a connection is deleted,
 * because two connections may share one wallet (an Autonomous Database wallet holds the
 * high, medium and low services, and pointing a connection at each is the normal way to
 * use it). Reachability is the only safe test.
 *
 * The grace period covers the gap the wizard opens: a wallet is uploaded a few fields before
 * the connection that will point at it exists, and a registry change from somewhere else in
 * that window — a second browser tab deleting a connection — would otherwise collect it out
 * from under the form. An abandoned upload is swept up by the next prune after an hour.
 */
function pruneWallets() {
  const inUse = new Set([...registry.values()].map((c) => c.walletId).filter(Boolean));
  let dirs: string[];
  try {
    dirs = fs.readdirSync(WALLET_DIR);
  } catch {
    return; // nothing has ever been uploaded
  }
  for (const dir of dirs) {
    if (!isWalletId(dir) || inUse.has(dir)) continue;
    try {
      if (Date.now() - fs.statSync(walletPath(dir)).mtimeMs < WALLET_GRACE_MS) continue;
      fs.rmSync(walletPath(dir), { recursive: true, force: true });
    } catch (e) {
      console.error(`Could not remove the unused wallet ${dir}:`, e);
    }
  }
}

/* ---------------- Workspace users: real server-side role enforcement ----------------
 * `accessRole` used to be a client-side dropdown backed by localStorage — cosmetic only,
 * trivially bypassed by anyone editing localStorage or calling the API directly. This
 * replaces it with named accounts the server actually authenticates.
 *
 * As long as no account exists (the out-of-the-box state), the app behaves exactly as
 * before: no login prompt, full access, role "Administrator". Creating the first account
 * (via POST /api/users, open to everyone until one exists) switches the whole server over
 * to requiring HTTP Basic auth with a real username/password on every request.
 */
const ROLES: Role[] = ["Administrator", "Developer", "Analyst", "Viewer"];
const FULL_ACCESS_ROLES: Role[] = ["Administrator", "Developer"];

type PublicUser = Omit<StoredUser, "salt" | "hash">;
const toPublicUser = ({ salt: _salt, hash: _hash, ...rest }: StoredUser): PublicUser => rest;

const USERS_FILE = path.join(DATA_DIR, "users.json");
const users = loadUserStore(USERS_FILE); // keyed by lowercase email; load errors abort startup

/** scrypt needs no extra dependency and (unlike a plain hash) is deliberately slow to brute-force. */
function hashPassword(password: string, salt: Buffer = randomBytes(16)) {
  return { salt: salt.toString("base64"), hash: scryptSync(password, salt, 64).toString("base64") };
}
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

/**
 * `hashPassword`'s async twin, off the event loop for the same reason `verifyPassword` is:
 * `POST /api/session/password` calls this on every request from any authenticated account,
 * so a synchronous derivation there is a self-service event-loop DoS, not just a slow path.
 */
async function hashPasswordAsync(password: string, salt: Buffer = randomBytes(16)) {
  const hash = await scryptAsync(password, salt, 64);
  return { salt: salt.toString("base64"), hash: hash.toString("base64") };
}

/**
 * Deliberately expensive, so it must not run on the event loop. HTTP Basic replays the
 * credential on *every* request — each API call and each static asset — and the derivation
 * runs for a wrong password just as long as for a right one. Synchronously that blocked the
 * process for tens of milliseconds at a time and handed anyone who knew one account email a
 * denial of service; on the thread pool a burst no longer stalls unrelated requests.
 */
async function verifyPassword(password: string, salt: string, hash: string): Promise<boolean> {
  const candidate = await scryptAsync(password, Buffer.from(salt, "base64"), 64);
  const stored = Buffer.from(hash, "base64");
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

/**
 * A salt/hash pair with no account behind it, generated once at startup. An unknown or
 * suspended username short-circuited straight to a 401 with no derivation, while a known
 * email with a wrong password waited on scrypt first — sub-millisecond versus tens of
 * milliseconds is enough to enumerate which emails hold accounts before ever guessing a
 * password. Running the same derivation against this dummy pair for the short-circuit case
 * costs the same wall-clock time as a real wrong-password check, without needing a real
 * account to compare against.
 */
const DUMMY_CREDENTIAL = hashPassword(randomBytes(24).toString("base64"));

/**
 * Verified credentials, keyed by a SHA-256 of the raw `Authorization` header, so a page load
 * costs one derivation instead of one per request. Only successful verifications are stored,
 * which bounds the map by the number of real accounts; `AUTH_CACHE_MAX` guards the rest.
 *
 * Entries are cheap to throw away, and `saveUsers` throws all of them away: a password
 * change, a suspension or a deletion takes effect on the very next request rather than
 * whenever the TTL happens to lapse.
 */
const AUTH_CACHE_TTL_MS = 5 * 60_000;
const AUTH_CACHE_MAX = 500;
/** `email: null` marks the break-glass token, which has no stored account. */
const authCache = new Map<string, { email: string | null; expires: number }>();
function rememberAuth(key: string, email: string | null) {
  if (authCache.size >= AUTH_CACHE_MAX) authCache.clear();
  authCache.set(key, { email, expires: Date.now() + AUTH_CACHE_TTL_MS });
}

/**
 * Per-address failure counter. The cache above only helps credentials that are *correct*;
 * guesses still reach scrypt, and there is no lockout anywhere else. Ten failures inside a
 * minute buy a minute of 429s from that address, during which no derivation runs at all —
 * which is the point, since the cost is the attack.
 *
 * Every failure is also logged with the address and the username attempted — there is no
 * server-side audit trail otherwise (see the "Known gaps" note in security.md), and this is
 * the one place cheap enough to add without a real logging subsystem. The username in the
 * log is for the operator's own console, never echoed back to the caller, so logging it
 * doesn't reopen the enumeration this same change closes at the HTTP layer.
 */
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const AUTH_COOLDOWN_MS = 60_000;
const AUTH_FAILURE_MAX_TRACKED = 1000;
const authFailures = new Map<string, { count: number; since: number; until: number }>();
const authConcurrency = new AuthConcurrency();
function authCooldownRemaining(ip: string): number {
  return Math.max(0, (authFailures.get(ip)?.until ?? 0) - Date.now());
}
function recordAuthFailure(ip: string, username: string) {
  console.warn(`Failed sign-in for "${username}" from ${ip || "(no address)"}`);
  const now = Date.now();
  if (authFailures.size >= AUTH_FAILURE_MAX_TRACKED && !authFailures.has(ip)) {
    for (const [addr, e] of authFailures) {
      if (e.until <= now && now - e.since > AUTH_FAILURE_WINDOW_MS) authFailures.delete(addr);
    }
    // The sweep above only catches entries that have already expired. With enough distinct
    // addresses still active inside their window, that leaves nothing to reclaim and the map
    // would grow without bound — so once it's still full, evict the oldest tracked addresses
    // until it isn't. `Map` preserves insertion order, so the first key is the oldest.
    while (authFailures.size >= AUTH_FAILURE_MAX_TRACKED) {
      const oldest = authFailures.keys().next().value;
      if (oldest === undefined) break;
      authFailures.delete(oldest);
    }
  }
  const entry = authFailures.get(ip);
  if (!entry || now - entry.since > AUTH_FAILURE_WINDOW_MS) {
    authFailures.set(ip, { count: 1, since: now, until: 0 });
    return;
  }
  entry.count += 1;
  if (entry.count >= AUTH_FAILURE_LIMIT) {
    entry.until = now + AUTH_COOLDOWN_MS;
    entry.count = 0;
    entry.since = now;
  }
}

function saveUsers() {
  authCache.clear(); // a changed, suspended or deleted account must not ride a cached verification
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_FILE, JSON.stringify([...users.values()], null, 2), { mode: 0o600 });
  } catch (e) {
    console.error("Could not persist users:", e);
  }
}

/**
 * True once changing (or removing, via `statusOverride: "Suspended"`) `targetId` would
 * leave zero active Administrators — the guard against a self-inflicted lockout.
 */
function wouldOrphanAdministrators(targetId: string, roleOverride?: Role, statusOverride?: "Active" | "Suspended"): boolean {
  const stillActiveAdmin = [...users.values()].some((u) => {
    const role = u.id === targetId ? roleOverride ?? u.role : u.role;
    const status = u.id === targetId ? statusOverride ?? u.status : u.status;
    return role === "Administrator" && status === "Active";
  });
  return !stillActiveAdmin;
}

/**
 * Closes every pooled session held for a connection without forgetting the
 * connection itself. Returns true when something was actually open — the caller
 * uses it to tell "disconnected" from "already disconnected".
 */
async function closePools(c: LiveConnection): Promise<boolean> {
  aiConnections.disconnect(c);
  const worksheetsWereOpen = await worksheetSessions.closeDatabase(c.id);
  const poolWasOpen = await closeOraPool(c);
  return worksheetsWereOpen || poolWasOpen;
}

function pickConfig(body: any): ConnConfig {
  const authMode: AuthMode = body?.authMode === "wallet" ? "wallet" : "basic";
  const walletId = String(body?.walletId ?? "");
  const role = normalizeRole(body?.role);
  return {
    name: String(body?.name ?? "").slice(0, 120),
    engine: "oracle",
    host: String(body?.host ?? ""),
    port: Number(body?.port ?? 0),
    user: String(body?.user ?? ""),
    password: String(body?.password ?? ""),
    database: String(body?.database ?? ""),
    // read-only unless the caller explicitly opts out — a connection created without
    // saying anything about writes is treated as the safest thing it could be
    readOnly: body?.readOnly !== false,
    authMode,
    role,
    // The wallet fields are dropped outright in basic mode, so switching a connection back
    // to host/port cannot leave a stale wallet behind for `pruneWallets` to keep alive.
    ...(authMode === "wallet"
      ? {
          walletId: isWalletId(walletId) ? walletId : "",
          walletPassword: String(body?.walletPassword ?? ""),
        }
      : {}),
  };
}

/**
 * Fills in the endpoint a wallet connection points at, from the wallet's own tnsnames.ora.
 *
 * `host` and `port` are display and bookkeeping values in wallet mode — the connection is
 * made through the alias — but they are what the UI shows, what `sameEndpoint` compares and
 * what `withNetworkHint` reads, so they are derived here rather than trusted from the
 * request or left blank.
 */
function resolveWalletEndpoint(cfg: ConnConfig): ConnConfig {
  if (cfg.authMode !== "wallet" || !cfg.walletId) return cfg;
  const svc = walletServices(cfg.walletId)?.find((s) => s.alias.toLowerCase() === cfg.database.trim().toLowerCase());
  if (!svc) return cfg;
  return { ...cfg, database: svc.alias, host: svc.host, port: svc.port };
}

/** closing character of an Oracle q-quote delimiter: q'[…]' and friends are mirrored, everything else is itself */
const Q_QUOTE_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/**
 * Comments and string literals blanked. Quoted identifiers survive so the target can still be named.
 *
 * This is a single left-to-right scan, not a chain of `replace()` calls, and that
 * matters for correctness: whichever construct opens *first* in the text has to win.
 * Replacing comments before literals let `… ename = '--' FOR UPDATE` lose everything
 * after the quoted `--` (so it classified as a read); replacing literals first breaks
 * the mirror case, an apostrophe inside a comment swallowing the rest of the statement.
 * Only a single pass gets both right, and it also lets `"it's"` stay an identifier and
 * Oracle's `q'[…]'` literals be recognised as literals.
 */
function stripSqlNoise(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    // q'[ … ]' / q'{ … }' / q'! … !' — an alternative-quoting literal, blanked like any other
    if ((ch === "q" || ch === "Q") && next === "'" && i + 2 < sql.length) {
      const open = sql[i + 2];
      const close = Q_QUOTE_CLOSE[open] ?? open;
      let j = i + 3;
      while (j < sql.length && !(sql[j] === close && sql[j + 1] === "'")) j++;
      i = j < sql.length ? j + 2 : sql.length;
      out += "''";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; } // '' is an escaped quote, not the end
          i++;
          break;
        }
        i++;
      }
      out += "''";
      continue;
    }
    // quoted identifiers are copied verbatim: they name the target, and their contents
    // must not be able to open a comment or a literal
    if (ch === '"' || ch === "`") {
      const end = sql.indexOf(ch, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Read-only guard: strips comments/string literals, then requires the statement
 * to start with a read verb AND contain no write/DDL verbs anywhere (this also
 * catches Oracle `WITH … DELETE` and `SELECT … FOR UPDATE`).
 */
function isReadStatement(sql: string): boolean {
  const stripped = stripSqlNoise(sql).replace(/"[^"]*"/g, '""').replace(/`[^`]*`/g, "``");
  if (!/^\s*(select|with|show|desc|describe|explain)\b/i.test(stripped)) return false;
  // Oracle 12c+ lets a WITH clause carry a whole PL/SQL routine, which can do anything
  // an autonomous transaction can — the statement still starts with WITH and needs none
  // of the blacklisted verbs to write. Treat it as a write, always.
  if (/^\s*with\b[\s\S]*\b(function|procedure)\b/i.test(stripped)) return false;
  return !/\b(insert|update|delete|merge|drop|create|alter|truncate|grant|revoke|rename|flashback|purge|call|execute|lock)\b/i.test(stripped);
}

/**
 * Analyst's server-side ceiling: the exact single-table preview the Data Browser itself
 * generates (see `previewSql` in src/components/DataBrowser.tsx) — not just any SELECT.
 * The server can't tell "typed in the worksheet" from "generated by the preview panel"
 * any other way, since both arrive as the same SQL text.
 */
function isDataBrowserPreviewSql(sql: string): boolean {
  const match = /^\s*SELECT\s+\*\s+FROM\s+"[^"]+"\s+FETCH\s+FIRST\s+([0-9]+)\s+ROWS\s+ONLY\s*;?\s*$/i.exec(sql);
  return !!match && Number(match[1]) >= 1 && Number(match[1]) <= MAX_ROWS;
}

/** Returns an error message when `role` isn't allowed to run `sql` at all, else null.
 *  Administrator/Developer are unrestricted here (the write guard below still applies). */
function roleQueryDenial(role: Role, sql: string): string | null {
  if (FULL_ACCESS_ROLES.includes(role)) return null;
  if (role === "Analyst") {
    return isDataBrowserPreviewSql(sql)
      ? null
      : "Analyst access is limited to browsing table data.";
  }
  // Viewer
  return isReadStatement(sql) ? null : "Viewer access is read-only — only SELECT statements can run.";
}

/* ---------------- Write guard: read-only by default ----------------
 * Nothing that changes the database runs unless the request explicitly
 * acknowledges it (`confirm: true`). The server classifies the operation and
 * hands the UI the wording for its dialog, so the browser never decides on its
 * own what counts as dangerous — one classifier, no client/server drift.
 */

type GuardLevel = "read" | "write" | "destructive";

interface StatementClass {
  level: GuardLevel;
  verb: string;
  /** object the statement acts on, best-effort ("" when it can't be named) */
  target: string;
}

/** What the UI needs to render a confirmation dialog for a pending operation. */
interface GuardConfirmation extends StatementClass {
  title: string;
  body: string;
  confirmLabel: string;
  /** true = red/danger styling: irreversible or data-destroying */
  danger: boolean;
}

/** object keyword that may sit between the verb and the name (DROP **TABLE** FOO) */
const OBJ_KIND =
  "(?:table|index|view|materialized\\s+view|sequence|procedure|function|package(?:\\s+body)?|trigger|type(?:\\s+body)?|synonym|database\\s+link|user|role|tablespace|database|schema|constraint|column)";
// the name is optional throughout: `SELECT … FOR UPDATE` has a verb and no target, and a
// verb we can't attach a name to still has to be classified rather than fall through
const DESTRUCTIVE_RE = new RegExp(
  `\\b(drop|truncate|delete|alter|grant|revoke|rename|flashback|purge)\\b(?:\\s+(?:from\\s+|${OBJ_KIND}\\s+)?(?:if\\s+exists\\s+)?([A-Za-z_"][A-Za-z0-9_$#."]*)?)?`,
  "i"
);
const WRITE_RE = new RegExp(
  `\\b(insert|update|merge|create|call|exec(?:ute)?|lock|comment|analyze|begin|declare)\\b(?:\\s+(?:into\\s+|on\\s+|or\\s+replace\\s+)?(?:${OBJ_KIND}\\s+)?(?:if\\s+not\\s+exists\\s+)?([A-Za-z_"][A-Za-z0-9_$#."]*)?)?`,
  "i"
);

/**
 * Classify one statement. Anything that isn't provably a read is a write, and
 * anything unrecognised stays a write — the default has to be "ask", never "run".
 */
function classifyStatement(sql: string): StatementClass {
  if (isReadStatement(sql)) return { level: "read", verb: "SELECT", target: "" };
  const stripped = stripSqlNoise(sql);
  const name = (raw: string | undefined) => (raw ?? "").replace(/"/g, "").toUpperCase();
  const d = stripped.match(DESTRUCTIVE_RE);
  if (d) {
    const verb = d[1].toUpperCase();
    // GRANT SELECT ON T TO U — the first identifier is a privilege, not an object
    const target = verb === "GRANT" || verb === "REVOKE" ? "privileges" : name(d[2]);
    return { level: "destructive", verb, target };
  }
  const w = stripped.match(WRITE_RE);
  if (w) return { level: "write", verb: w[1].toUpperCase(), target: name(w[2]) };
  return { level: "write", verb: "STATEMENT", target: "" };
}

/** Human wording for the confirmation dialog of a SQL statement. */
function describeStatement(cls: StatementClass, connName: string): GuardConfirmation {
  const on = cls.target ? ` on ${cls.target}` : "";
  const irreversible = cls.verb === "DROP" || cls.verb === "TRUNCATE" || cls.verb === "PURGE";
  const body =
    irreversible
      ? `${cls.verb}${on} permanently removes objects or data from "${connName}" and cannot be rolled back.`
    : cls.verb === "DELETE"
      ? `DELETE${on} removes rows from the live database "${connName}".`
    : cls.verb === "ALTER" || cls.verb === "RENAME"
      ? `${cls.verb}${on} changes the structure of a live object in "${connName}". Dependent objects may become invalid.`
    : cls.verb === "GRANT" || cls.verb === "REVOKE"
      ? `${cls.verb} changes privileges on "${connName}".`
    : /^CREATE/.test(cls.verb)
      ? `CREATE${on} writes to the schema of "${connName}" and replaces the object if it already exists.`
      : `${cls.verb}${on} modifies data in the live database "${connName}".`;
  return {
    ...cls,
    title: `Confirm ${cls.verb}${cls.target ? ` on ${cls.target}` : ""}`,
    body,
    confirmLabel: `Run ${cls.verb}`,
    danger: cls.level === "destructive",
  };
}

/** Worst level across a DDL batch, so one DROP in a script makes the whole batch destructive. */
function classifyBatch(statements: string[]): StatementClass {
  let worst: StatementClass = { level: "read", verb: "STATEMENT", target: "" };
  for (const s of statements) {
    const c = classifyStatement(s);
    if (c.level === "destructive") return c;
    if (c.level === "write" && worst.level === "read") worst = c;
  }
  return worst;
}

/** The caller has explicitly acknowledged this specific operation. */
function acknowledged(req: express.Request): boolean {
  return req.body?.confirm === true;
}

/** Confirmation for an operation that isn't raw SQL (import, compile, maintenance, …). */
function describeOperation(o: {
  level: Exclude<GuardLevel, "read">;
  verb: string;
  target: string;
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
}): GuardConfirmation {
  return { ...o, danger: o.danger ?? o.level === "destructive" };
}

/** 409 + everything the UI needs to ask the user. Management-endpoint style. */
function confirmRequired(res: express.Response, confirmation: GuardConfirmation) {
  return res.status(409).json({
    error: `${confirmation.title} — this operation changes the database and needs confirmation.`,
    code: "CONFIRM_REQUIRED",
    confirmation,
  });
}

function validate(cfg: ConnConfig): string | null {
  if (cfg.engine !== "oracle") return "Only Oracle Database connections are supported";
  if (cfg.authMode === "wallet") {
    if (!cfg.walletId) return "Upload the Oracle Cloud wallet zip for this connection";
    const services = walletServices(cfg.walletId);
    if (!services) return "That wallet is no longer on this server — upload the wallet zip again";
    if (!cfg.database) return "Choose a database service from the wallet (e.g. the _high alias)";
    if (!services.some((s) => s.alias.toLowerCase() === cfg.database.trim().toLowerCase())) {
      return `The wallet has no service called "${cfg.database}"`;
    }
    if (!cfg.user) return "Username is required";
    return null;
  }
  if (!cfg.host) return "Host is required";
  if (cfg.engine === "oracle" && !cfg.database) return "Service name is required for Oracle (e.g. FREEPDB1)";
  if (!Number.isFinite(cfg.port) || cfg.port < 1 || cfg.port > 65535) return "Invalid port";
  return null;
}

function errMsg(e: unknown): string {
  const err = e as { sqlMessage?: string; message?: string; code?: string; errors?: { code?: string; message?: string }[] };
  if (err.sqlMessage) return err.sqlMessage;
  // Node AggregateError (e.g. ECONNREFUSED on localhost -> ::1 + 127.0.0.1) has an empty message
  if (err.errors?.length) {
    const parts = [...new Set(err.errors.map((x) => x.code ?? x.message ?? ""))].filter(Boolean);
    if (parts.length) return parts.join(" / ");
  }
  return err.message || err.code || "Connection failed";
}

/**
 * True only when this process is actually inside a container. NODE_ENV is not a proxy for
 * that — the supported production install (`npm run build && npm start`) sets NODE_ENV
 * to production on the host, where a "you are in Docker" hint is simply wrong.
 */
const IN_CONTAINER = fs.existsSync("/.dockerenv");

/** Adds a container-networking hint when a connection to localhost is refused from inside one. */
function withNetworkHint(msg: string, host: string): string {
  const refused = /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|NJS-5\d\d|Connection failed/i.test(msg);
  const isLocal = ["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase());
  if (IN_CONTAINER && refused && isLocal) {
    return `${msg} — this app runs inside a container, where "localhost" is the container itself. Use host.docker.internal to reach a database on your machine, or the container name if it runs in a container too.`;
  }
  return msg;
}

/**
 * Oracle 23ai/26ai appends a documentation link to most errors:
 *   ORA-00942: table or view "X"."Y" does not exist
 *   Help: https://docs.oracle.com/error-help/db/ora-00942/
 * Left in the message it renders as a wall of text with a bare URL in the middle. Split
 * it off so the UI can show it as what it is — a link, one click, out of the way.
 */
function splitHelpUrl(msg: string): { message: string; helpUrl?: string } {
  const m = msg.match(/\s*\bHelp:\s*(https?:\/\/\S+?)\/?\s*$/i);
  if (!m) return { message: msg };
  return { message: msg.slice(0, m.index).trimEnd(), helpUrl: m[1] };
}

function mapVal(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    // node-oracledb builds the Date from the Oracle value's own components in the process's
    // local zone, so toISOString() re-reads it as UTC and shifts every value by the local
    // offset — a DATE stored as 09:15 came back as 15:15 on a UTC-6 machine. An Oracle DATE
    // carries no time zone to convert into, so the local components go back out unchanged.
    const p = (n: number) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
  }
  if (Buffer.isBuffer(v)) return `0x${v.toString("hex").slice(0, 64)}`;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number" || typeof v === "string") return v;
  // node-oracledb streams BLOB (and CLOB when not fetchAsString) as a Lob object that
  // back-references its connection — JSON.stringify would hit that circular structure and
  // throw, killing the whole query. Show a typed placeholder instead of the bytes.
  if (v instanceof OraLob) return `[${v.type === oracledb.BLOB ? "BLOB" : "CLOB"}]`;
  // Oracle 23ai VECTOR columns arrive as a typed array (Float32Array for the usual
  // FLOAT32 format, Float64Array / Int8Array / Uint8Array for the others). Plain
  // JSON.stringify turns those into an object keyed by index — {"0":1.41,"1":0.6,…} —
  // which is not the value the user asked for and is far larger than the array form.
  // Buffers are already handled above, so they don't reach this branch.
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
    const nums = Array.from(v as unknown as ArrayLike<number>);
    // a float32 round-trips exactly at 9 significant digits; printing it at float64
    // precision (1.4140859842300415) adds ~40% to the payload and no information
    const out = v instanceof Float32Array ? nums.map((n) => Number(n.toPrecision(9))) : nums;
    return JSON.stringify(out);
  }
  // last resort: never let one unserializable/circular cell crash the result set
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/* ---------------- Oracle driver (node-oracledb Thin mode — no client install needed) ---------------- */

const oraConnectString = (c: ConnConfig) =>
  // In wallet mode the descriptor lives in the wallet's tnsnames.ora and `database` is the
  // alias into it — the host and port on the config are what that alias resolved to, kept
  // for display, not for dialling.
  c.authMode === "wallet" || c.database.trimStart().startsWith("(")
    ? c.database
    : `${c.host}:${c.port}/${c.database}`;

/**
 * The connection attributes that make an Oracle Cloud wallet work in Thin mode: the
 * directory holding `tnsnames.ora` (`configDir`, so the alias resolves) and the one holding
 * `ewallet.pem` with the password it is encrypted under (`walletLocation` / `walletPassword`,
 * so mutual TLS can complete). They are the same directory here. Empty in basic mode.
 */
function oraWalletOptions(c: ConnConfig): oracledb.ConnectionAttributes {
  if (c.authMode !== "wallet" || !c.walletId) return {};
  const dir = walletPath(c.walletId);
  return { configDir: dir, walletLocation: dir, ...(c.walletPassword ? { walletPassword: c.walletPassword } : {}) };
}

function oraConnectionOptions(c: ConnConfig): oracledb.ConnectionAttributes {
  return {
    user: c.user, password: c.password, connectString: oraConnectString(c),
    ...oraWalletOptions(c), connectTimeout: 8,
  };
}

/**
 * Privileged sessions bypass the pool: `createPool` takes no `privilege`, so a connection
 * that has to be AS SYSDBA (or SYSOPER, SYSBACKUP…) is opened standalone for each query.
 */
async function getOraConn(c: LiveConnection): Promise<oracledb.Connection> {
  const availability = aiConnections.capture(c);
  const privilege = oraPrivilege(c);
  let conn: oracledb.Connection;
  if (privilege !== undefined) {
    conn = await setOraSessionModule(await oracledb.getConnection({
      ...oraConnectionOptions(c), privilege,
    }));
  }
  else {
    const pool = await getOraPool(c, () => ({ ...oraConnectionOptions(c), poolMin: 0, poolMax: 4 }));
    conn = await setOraSessionModule(await pool.getConnection());
  }
  return aiConnections.acceptConnection(c, availability, conn, session => session.close({ drop: true }).catch(() => {}));
}

async function oraTest(cfg: ConnConfig): Promise<string> {
  const privilege = oraPrivilege(cfg);
  return testOracleConnection({
    ...oraConnectionOptions(cfg),
    ...(privilege !== undefined ? { privilege } : {}),
  }, effectiveRole(cfg));
}

/**
 * Tree groups read in bulk from USER_OBJECTS, each with the `object_type` it lists.
 * `bodyType` is a second type that shares the parent's name: a package whose **body**
 * fails to compile is what SQL Developer marks invalid, so both types condemn the entry.
 */
const ORA_OBJ_GROUPS: { label: string; kind: string; type: string; bodyType?: string }[] = [
  { label: "Indexes", kind: "index", type: "INDEX" },
  { label: "Packages", kind: "package", type: "PACKAGE", bodyType: "PACKAGE BODY" },
  { label: "Procedures", kind: "procedure", type: "PROCEDURE" },
  { label: "Functions", kind: "function", type: "FUNCTION" },
  { label: "Operators", kind: "operator", type: "OPERATOR" },
  { label: "Queues", kind: "queue", type: "QUEUE" },
  { label: "Triggers", kind: "trigger", type: "TRIGGER" },
  { label: "Types", kind: "type", type: "TYPE", bodyType: "TYPE BODY" },
  { label: "Sequences", kind: "sequence", type: "SEQUENCE" },
  { label: "Materialized Views", kind: "view", type: "MATERIALIZED VIEW" },
  { label: "Synonyms", kind: "synonym", type: "SYNONYM" },
  { label: "Scheduler", kind: "job", type: "JOB" },
];

/** Object types read in bulk from USER_OBJECTS. */
const ORA_OBJ_TYPES = ORA_OBJ_GROUPS.map((g) => g.type);

/**
 * Objects the dictionary reports as broken, for the tree's red icons.
 *
 * `status = 'INVALID'` and not `<> 'VALID'` on purpose: USER_OBJECTS also answers `'N/A'`
 * (partitioned indexes, some scheduler objects), and painting those red would be a false
 * alarm on a perfectly healthy schema. An index that really is broken says so in
 * USER_INDEXES/USER_IND_PARTITIONS instead, which is where the second query looks.
 */
const ORA_INVALID_OBJECTS = `SELECT object_type, object_name FROM user_objects
   WHERE status = 'INVALID' AND object_name NOT LIKE 'BIN$%'`;
const ORA_DISABLED_SQL: Record<string, string> = {
  trigger: "SELECT trigger_name FROM user_triggers WHERE status = 'DISABLED'",
  job: "SELECT job_name FROM user_scheduler_jobs WHERE enabled = 'FALSE'",
};
const ORA_UNUSABLE_INDEXES = `SELECT index_name FROM user_indexes WHERE status = 'UNUSABLE'
   UNION SELECT index_name FROM user_ind_partitions WHERE status = 'UNUSABLE'`;

/** Index internals promoted to their own group (see ORA_SYSGEN_TABLE) — needed by both readers. */
const ORA_SYSGEN_TABLES_SQL = `SELECT table_name FROM user_tables
   WHERE (table_name LIKE 'DR$%' OR table_name LIKE 'DR#%' OR table_name LIKE 'RUPD$%')
   ORDER BY table_name`;
const ORA_OTHER_USERS_SQL = "SELECT username FROM all_users WHERE oracle_maintained = 'N' ORDER BY username";

/**
 * Categories with their own dictionary view. Each is fetched independently and
 * tolerates failure (missing feature/privilege in a given edition → empty list).
 */
const ORA_DEDICATED: { label: string; kind: string; sql: string }[] = [
  { label: "Queues Tables", kind: "table", sql: "SELECT queue_table FROM user_queue_tables ORDER BY 1" },
  { label: "Materialized View Logs", kind: "table", sql: "SELECT log_table FROM user_mview_logs ORDER BY 1" },
  {
    label: "Public Synonyms", kind: "synonym",
    // only synonyms pointing at user-created schemas — the full list is thousands of Oracle-owned entries
    sql: `SELECT synonym_name FROM all_synonyms WHERE owner = 'PUBLIC'
          AND table_owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N')
          ORDER BY 1 FETCH FIRST 500 ROWS ONLY`,
  },
  { label: "Database Links", kind: "dblink", sql: "SELECT db_link FROM user_db_links ORDER BY 1" },
  { label: "Public Database Links", kind: "publicdblink", sql: "SELECT db_link FROM all_db_links WHERE owner = 'PUBLIC' ORDER BY 1" },
  { label: "Directories", kind: "directory", sql: "SELECT directory_name FROM all_directories ORDER BY 1" },
  { label: "Editions", kind: "edition", sql: "SELECT edition_name FROM all_editions ORDER BY 1" },
  { label: "XML Schemas", kind: "xmlschema", sql: "SELECT schema_url FROM user_xml_schemas ORDER BY 1" },
  { label: "Analytic Views", kind: "analyticview", sql: "SELECT analytic_view_name FROM user_analytic_views ORDER BY 1" },
  { label: "Property Graph", kind: "graph", sql: "SELECT graph_name FROM user_property_graphs ORDER BY 1" },
  { label: "RDF Semantic Graph", kind: "graph", sql: "SELECT model_name FROM mdsys.sem_model$ ORDER BY 1" },
  { label: "Recycle Bin", kind: "recycle", sql: "SELECT DISTINCT original_name FROM user_recyclebin ORDER BY 1" },
];

/**
 * `user_tables` rows that are an implementation detail of something else, not a table
 * the user modelled. A single Oracle Text CONTEXT index adds ten `DR$<index>$B/$C/$G/…`
 * tables: in one real 37-table schema they were 20 of the entities and 90 of the 201
 * columns, which is enough to bury the business tables in a diagram
 * prompt. Materialized views and mview logs own a table of the same name too, and both
 * already have their own node in the tree — listing them under *Tables* is a duplicate.
 *
 * `$` and `#` are not LIKE metacharacters, so these patterns need no ESCAPE clause.
 */
const oraSysgenLike = (col = "table_name") =>
  `(${col} LIKE 'DR$%' OR ${col} LIKE 'DR#%' OR ${col} LIKE 'MLOG$%' OR ${col} LIKE 'RUPD$%')`;

const ORA_SYSGEN_TABLE = `(${oraSysgenLike()} OR table_name IN (SELECT mview_name FROM user_mviews))`;

/** Same, plus dropped tables still sitting in the recycle bin. */
const ORA_NOISE_TABLE = `(table_name LIKE 'BIN$%' OR ${ORA_SYSGEN_TABLE})`;

async function oraSchema(c: LiveConnection) {
  const conn = await getOraConn(c);
  const tryList = async (sql: string): Promise<string[]> => {
    try {
      const r = await conn.execute<[unknown]>(sql, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
      return (r.rows ?? []).map((x) => String(x[0]));
    } catch {
      return []; // feature not installed / no privilege — category stays visible but empty
    }
  };
  try {
    const tables = await conn.execute<[string, number | null]>(
      `SELECT table_name, num_rows FROM user_tables WHERE NOT ${ORA_NOISE_TABLE} ORDER BY table_name`,
      [], { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );
    // nothing disappears: the index/mview internals get their own group instead of
    // sitting between the business tables (mview and mview-log tables already have one)
    const sysgen = await tryList(ORA_SYSGEN_TABLES_SQL);
    const views = await conn.execute<[string]>(
      "SELECT view_name FROM user_views ORDER BY view_name",
      [], { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );
    const objs = await conn.execute<[string, string]>(
      `SELECT object_type, object_name FROM user_objects
       WHERE object_type IN (${ORA_OBJ_TYPES.map((t) => `'${t}'`).join(",")})
         AND object_name NOT LIKE 'BIN$%'
       ORDER BY object_name`,
      [], { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );
    const objRows = objs.rows ?? [];
    const byType = (t: string) => objRows.filter((r) => r[0] === t).map((r) => r[1]);

    // Validity for the whole schema in one pass: even a 19k-object dictionary schema has a
    // handful of INVALID rows, so this is far cheaper than a status column on every group.
    // A failure leaves `invalidByType` null and every group *untracked* — an uncoloured tree
    // is honest, an all-green one would be a lie.
    let invalidByType: Record<string, string[]> | null = null;
    try {
      const inv = await conn.execute<[string, string]>(ORA_INVALID_OBJECTS, [], {
        outFormat: oracledb.OUT_FORMAT_ARRAY,
      });
      const m: Record<string, string[]> = {};
      for (const [type, name] of inv.rows ?? []) (m[type] ||= []).push(name);
      invalidByType = m;
    } catch {
      invalidByType = null;
    }
    const unusableIdx = invalidByType ? await tryList(ORA_UNUSABLE_INDEXES) : [];
    const invalidFor = (g: (typeof ORA_OBJ_GROUPS)[number]): string[] | undefined => {
      if (!invalidByType) return undefined;
      const names = [...(invalidByType[g.type] ?? []), ...(g.bodyType ? invalidByType[g.bodyType] ?? [] : [])];
      if (g.type === "INDEX") names.push(...unusableIdx);
      return [...new Set(names)];
    };
    const disabledByKind: Record<string, string[]> = {};
    for (const [kind, sql] of Object.entries(ORA_DISABLED_SQL)) disabledByKind[kind] = await tryList(sql);
    /** an object-type group, with the names the dictionary says are broken */
    const og = (label: string) => {
      const g = ORA_OBJ_GROUPS.find((x) => x.label === label)!;
      return { label: g.label, kind: g.kind, items: byType(g.type), invalid: invalidFor(g), disabled: disabledByKind[g.kind] };
    };

    // The dedicated-type queries are independent, so a second pooled connection runs half
    // of them while `conn` runs the other half — cutting this section's latency roughly
    // in half instead of the previous fully serial loop. Each half still runs its own
    // queries one at a time: a single node-oracledb connection cannot execute concurrently.
    const dedicated: Record<string, string[]> = {};
    {
      const conn2 = await getOraConn(c);
      const tryList2 = async (sql: string): Promise<string[]> => {
        try {
          const r = await conn2.execute<[unknown]>(sql, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
          return (r.rows ?? []).map((x) => String(x[0]));
        } catch {
          return [];
        }
      };
      try {
        const mid = Math.ceil(ORA_DEDICATED.length / 2);
        const runHalf = async (items: typeof ORA_DEDICATED, list: typeof tryList) => {
          const out: [string, string[]][] = [];
          for (const d of items) out.push([d.label, await list(d.sql)]);
          return out;
        };
        const [first, second] = await Promise.all([
          runHalf(ORA_DEDICATED.slice(0, mid), tryList),
          runHalf(ORA_DEDICATED.slice(mid), tryList2),
        ]);
        for (const [label, items] of [...first, ...second]) dedicated[label] = items;
      } finally {
        await conn2.close();
      }
    }
    const users = await tryList(ORA_OTHER_USERS_SQL);

    const dGroup = (label: string) => {
      const d = ORA_DEDICATED.find((x) => x.label === label)!;
      return { label: d.label, kind: d.kind, items: dedicated[label] };
    };

    // ordered to mirror SQL Developer's connection tree
    const extras = [
      og("Indexes"),
      og("Packages"),
      og("Procedures"),
      og("Functions"),
      og("Operators"),
      og("Queues"),
      dGroup("Queues Tables"),
      og("Triggers"),
      og("Types"),
      og("Sequences"),
      og("Materialized Views"),
      dGroup("Materialized View Logs"),
      og("Synonyms"),
      dGroup("Public Synonyms"),
      dGroup("Database Links"),
      dGroup("Public Database Links"),
      dGroup("Directories"),
      dGroup("Editions"),
      dGroup("XML Schemas"),
      dGroup("Analytic Views"),
      og("Scheduler"),
      dGroup("Property Graph"),
      dGroup("RDF Semantic Graph"),
      { label: "System-Generated Tables", kind: "table", items: sysgen, invalid: invalidByType ? [] : undefined },
      dGroup("Recycle Bin"),
      { label: "Other Users", kind: "user", items: users },
    ];
    return {
      schemaName: c.user.toUpperCase(),
      tables: (tables.rows ?? []).map((r) => ({ name: r[0], rowCount: Number(r[1] ?? 0) })),
      views: (views.rows ?? []).map((r) => r[0]),
      // a table is never INVALID in the dictionary, so an empty list is the truthful answer:
      // it tells the tree "validity is known here" and every table renders as healthy
      invalidTables: invalidByType ? [] : undefined,
      invalidViews: invalidByType ? invalidByType["VIEW"] ?? [] : undefined,
      extras,
    };
  } finally {
    await conn.close();
  }
}

interface SchemaGroupResult {
  label: string;
  kind: string;
  items: string[];
  invalid?: string[];
  disabled?: string[];
  rowCounts?: Record<string, number>;
}

/**
 * Re-read a single Oracle group (the tree's per-type Refresh). Same queries `oraSchema` runs,
 * narrowed to one type, so a refreshed group is indistinguishable from a full reload.
 *
 * `label` arrives from the query string and is only ever *matched* against the constants
 * above — nothing from the request is interpolated into SQL. An unknown label returns null,
 * which the route turns into a 400 rather than an empty group that looks like a dropped type.
 */
async function oraGroup(c: LiveConnection, label: string): Promise<SchemaGroupResult | null> {
  const conn = await getOraConn(c);
  const list = async (sql: string, tolerant = false): Promise<string[]> => {
    try {
      const r = await conn.execute<[unknown]>(sql, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
      return (r.rows ?? []).map((x) => String(x[0]));
    } catch (e) {
      if (tolerant) return []; // feature not installed / no privilege, as in oraSchema
      throw e;
    }
  };
  try {
    if (label === "Tables" || label === "System-Generated Tables") {
      const sysgen = label !== "Tables";
      const r = await conn.execute<[string, number | null]>(
        sysgen
          ? ORA_SYSGEN_TABLES_SQL
          : `SELECT table_name, num_rows FROM user_tables WHERE NOT ${ORA_NOISE_TABLE} ORDER BY table_name`,
        [], { outFormat: oracledb.OUT_FORMAT_ARRAY }
      );
      const rows = r.rows ?? [];
      return {
        label, kind: "table", items: rows.map((x) => x[0]), invalid: [],
        ...(sysgen ? {} : { rowCounts: Object.fromEntries(rows.map((x) => [x[0], Number(x[1] ?? 0)])) }),
      };
    }
    if (label === "Views") {
      return {
        label, kind: "view",
        items: await list("SELECT view_name FROM user_views ORDER BY view_name"),
        invalid: await list(`SELECT object_name FROM user_objects
                             WHERE object_type = 'VIEW' AND status = 'INVALID' AND object_name NOT LIKE 'BIN$%'`),
      };
    }
    const g = ORA_OBJ_GROUPS.find((x) => x.label === label);
    if (g) {
      const types = g.bodyType ? [g.type, g.bodyType] : [g.type];
      const r = await conn.execute<[string, string, string]>(
        `SELECT object_type, object_name, status FROM user_objects
         WHERE object_type IN (${types.map((t) => `'${t}'`).join(",")})
           AND object_name NOT LIKE 'BIN$%'
         ORDER BY object_name`,
        [], { outFormat: oracledb.OUT_FORMAT_ARRAY }
      );
      const rows = r.rows ?? [];
      const invalid = new Set(rows.filter((x) => x[2] === "INVALID").map((x) => x[1]));
      if (g.type === "INDEX") for (const n of await list(ORA_UNUSABLE_INDEXES, true)) invalid.add(n);
      return {
        label, kind: g.kind,
        items: rows.filter((x) => x[0] === g.type).map((x) => x[1]),
        invalid: [...invalid],
        disabled: ORA_DISABLED_SQL[g.kind] ? await list(ORA_DISABLED_SQL[g.kind], true) : undefined,
      };
    }
    const d = ORA_DEDICATED.find((x) => x.label === label);
    if (d) return { label, kind: d.kind, items: await list(d.sql, true) };
    if (label === "Other Users") return { label, kind: "user", items: await list(ORA_OTHER_USERS_SQL, true) };
    return null;
  } finally {
    await conn.close();
  }
}

/* ---------------- Oracle DBA Performance Advisor ---------------- */

type Row = Record<string, string | number | null>;
type Severity = "good" | "warning" | "serious" | "critical";

/** Run an Oracle query returning named columns, tolerating privilege/feature errors (→ []). */
async function oraRows(conn: oracledb.Connection, sql: string, binds: Record<string, unknown> = {}): Promise<Row[]> {
  try {
    const r = await conn.execute(sql, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    return (r.rows as Record<string, unknown>[] ?? []).map((row) => {
      const o: Row = {};
      for (const k in row) o[k] = mapVal(row[k]);
      return o;
    });
  } catch {
    return [];
  }
}

const numOf = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);

export interface PerfReport {
  resources: ResourceReport;
  engine: "oracle";
  scope: string;
  tiles: { label: string; value: string; sub?: string; tone?: "ok" | "warn" | "err" }[];
  series?: { label: string; unit: string; points: { t: string; v: number }[] };
  slowQueries: { sql: string; avgMs: number; execs: number; totalS: number }[];
  sessions: { id: string; user: string; program: string; status: string; event: string; seconds: number }[];
  storage: { name: string; usedMb: number; totalMb: number | null }[];
  activity: { at: string; text: string; kind: "ok" | "info" | "err" }[];
  note?: string;
}

async function oraPerf(c: LiveConnection): Promise<PerfReport> {
  const conn = await getOraConn(c);
  try {
    const activeSess = numOf(
      (await oraRows(conn, `SELECT COUNT(*) AS "n" FROM v$session WHERE status='ACTIVE' AND type='USER'`))[0]?.n
    );
    const totalSess = numOf((await oraRows(conn, `SELECT COUNT(*) AS "n" FROM v$session`))[0]?.n);
    const stor = (
      await oraRows(
        conn,
        `SELECT ROUND(df.total/1073741824, 2) AS "totalGb",
                ROUND((df.total - NVL(fs.free,0))/1073741824, 2) AS "usedGb"
         FROM (SELECT SUM(bytes) total FROM dba_data_files) df,
              (SELECT SUM(bytes) free FROM dba_free_space) fs`
      )
    )[0];
    const errs = numOf(
      (await oraRows(conn, `SELECT COUNT(*) AS "n" FROM v$diag_alert_ext WHERE message_type = 2 AND originating_timestamp > SYSTIMESTAMP - 1`))[0]?.n
    );

    // real per-minute history (last ~hour). In a PDB, v$sysmetric_history is empty
    // (metrics roll up to CDB root), so prefer the container-scoped view.
    let series: PerfReport["series"] | undefined;
    outer: for (const view of ["v$con_sysmetric_history", "v$sysmetric_history"]) {
      for (const metric of ["Executions Per Sec", "User Calls Per Sec", "Average Active Sessions"]) {
        const pts = await oraRows(
          conn,
          `SELECT TO_CHAR(begin_time,'HH24:MI') AS "t", ROUND(value,2) AS "v"
           FROM ${view} WHERE metric_name = '${metric}'
           ORDER BY begin_time`
        );
        if (pts.length) {
          series = { label: metric, unit: metric === "Average Active Sessions" ? "sessions" : "/sec", points: pts.map((p) => ({ t: String(p.t), v: numOf(p.v) })) };
          break outer;
        }
      }
    }

    const slow = await oraRows(
      conn,
      `SELECT SUBSTR(REPLACE(REPLACE(sql_text,CHR(10),' '),CHR(13),' '),1,120) AS "sql",
              ROUND(elapsed_time/GREATEST(executions,1)/1000,2) AS "avgMs",
              executions AS "execs", ROUND(elapsed_time/1e6,2) AS "totalS"
       FROM v$sqlstats WHERE executions > 0
       ORDER BY elapsed_time DESC FETCH FIRST 8 ROWS ONLY`
    );

    const sess = await oraRows(
      conn,
      `SELECT sid AS "id", NVL(username,'(background)') AS "user",
              NVL(program,'—') AS "program", status AS "status",
              NVL(event,'—') AS "event", NVL(last_call_et,0) AS "seconds"
       FROM v$session WHERE type='USER'
       ORDER BY DECODE(status,'ACTIVE',0,1), last_call_et DESC FETCH FIRST 10 ROWS ONLY`
    );

    const ts = await oraRows(
      conn,
      `SELECT tablespace_name AS "name",
              ROUND(m.used_space*t.block_size/1048576,1) AS "usedMb",
              ROUND(m.tablespace_size*t.block_size/1048576,1) AS "totalMb", ROUND(used_percent,1) AS "pct"
       FROM dba_tablespace_usage_metrics m JOIN dba_tablespaces t USING (tablespace_name) ORDER BY used_percent DESC`
    );

    const acts = await oraRows(
      conn,
      `SELECT TO_CHAR(last_active_time,'HH24:MI:SS') AS "at", sql_id AS "sqlId",
              SUBSTR(REPLACE(sql_text,CHR(10),' '),1,70) AS "txt"
       FROM v$sqlstats WHERE last_active_time IS NOT NULL
       ORDER BY last_active_time DESC FETCH FIRST 8 ROWS ONLY`
    );

    const resources = await readPerformanceResources(sql => oraRows(conn, sql));

    return {
      resources,
      engine: "oracle",
      scope: `${c.database} · ${c.user.toUpperCase()}`,
      tiles: [
        { label: "Active sessions", value: String(activeSess), sub: `${totalSess} total`, tone: activeSess > 20 ? "warn" : undefined },
        { label: "Storage used", value: stor ? `${numOf(stor.usedGb).toLocaleString()} GB` : "—", sub: stor ? `of ${numOf(stor.totalGb).toLocaleString()} GB allocated` : undefined },
        { label: "Tablespaces", value: String(ts.length), sub: ts[0] ? `top ${ts[0].name} at ${ts[0].pct}%` : undefined, tone: ts.some((t) => numOf(t.pct) > 85) ? "warn" : undefined },
        { label: "Alerts (24h)", value: String(errs), sub: errs ? "check the alert log" : "none", tone: errs > 0 ? "err" : "ok" },
      ],
      series,
      slowQueries: slow.map((r) => ({ sql: String(r.sql), avgMs: numOf(r.avgMs), execs: numOf(r.execs), totalS: numOf(r.totalS) })),
      sessions: sess.map((r) => ({ id: String(r.id), user: String(r.user), program: String(r.program), status: String(r.status), event: String(r.event), seconds: numOf(r.seconds) })),
      storage: ts.map((r) => ({ name: String(r.name), usedMb: numOf(r.usedMb), totalMb: numOf(r.totalMb) })),
      activity: acts.map((r) => ({ at: String(r.at), text: `${r.sqlId}: ${r.txt}`, kind: "info" as const })),
    };
  } finally {
    await conn.close();
  }
}

async function oraDba(c: LiveConnection) {
  const conn = await getOraConn(c);
  const q = async (sql: string): Promise<Row[]> => {
    try {
      const r = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
      return (r.rows as Record<string, unknown>[] ?? []).map((row) => {
        const o: Row = {};
        for (const k in row) o[k] = mapVal(row[k]);
        return o;
      });
    } catch {
      return []; // view not accessible with current privileges
    }
  };
  const num = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);

  try {
    const instance =
      (
        await q(
          `SELECT i.instance_name AS "name", i.version_full AS "version", i.status AS "status",
                  TO_CHAR(i.startup_time,'YYYY-MM-DD HH24:MI') AS "startup", i.host_name AS "host",
                  d.name AS "dbName", d.open_mode AS "openMode"
           FROM v$instance i CROSS JOIN v$database d`
        )
      )[0] ?? null;

    // v$sysmetric is often empty on a freshly-started instance, so compute ratios
    // from the always-populated cumulative counters instead (values are since startup).
    const round1 = (n: number) => Math.round(n * 10) / 10;
    const sysstat = await q(
      `SELECT name AS "n", value AS "v" FROM v$sysstat WHERE name IN
        ('physical reads cache','db block gets from cache','consistent gets from cache',
         'parse count (total)','parse count (hard)','execute count','user commits')`
    );
    const stat = (n: string) => num(sysstat.find((r) => r.n === n)?.v);
    const logical = stat("db block gets from cache") + stat("consistent gets from cache");
    const bufferHit = logical > 0 ? (1 - stat("physical reads cache") / logical) * 100 : 100;
    const totalParse = stat("parse count (total)");
    const softParse = totalParse > 0 ? (1 - stat("parse count (hard)") / totalParse) * 100 : 100;

    const libRows = await q(`SELECT SUM(pins) AS "pins", SUM(pinhits) AS "hits" FROM v$librarycache`);
    const libHit = num(libRows[0]?.pins) > 0 ? (num(libRows[0]?.hits) / num(libRows[0]?.pins)) * 100 : 100;

    const osRows = await q(`SELECT stat_name AS "n", value AS "v" FROM v$osstat WHERE stat_name IN ('BUSY_TIME','IDLE_TIME')`);
    const busy = num(osRows.find((r) => r.n === "BUSY_TIME")?.v);
    const idle = num(osRows.find((r) => r.n === "IDLE_TIME")?.v);
    const cpuPct = busy + idle > 0 ? (busy / (busy + idle)) * 100 : 0;

    const metrics = [
      { name: "Buffer Cache Hit Ratio", value: round1(bufferHit), unit: "%" },
      { name: "Library Cache Hit Ratio", value: round1(libHit), unit: "%" },
      { name: "Soft Parse Ratio", value: round1(softParse), unit: "%" },
      { name: "Host CPU Utilization (%)", value: round1(cpuPct), unit: "%" },
      { name: "Executions", value: stat("execute count"), unit: "since startup" },
      { name: "User Commits", value: stat("user commits"), unit: "since startup" },
    ];

    const waitEvents = await q(
      `SELECT event AS "event", total_waits AS "waits",
              ROUND(time_waited_micro/1e6, 2) AS "timeS",
              ROUND(average_wait*10, 2) AS "avgMs", wait_class AS "waitClass"
       FROM v$system_event WHERE wait_class <> 'Idle'
       ORDER BY time_waited_micro DESC FETCH FIRST 10 ROWS ONLY`
    );

    const topSql = await q(
      `SELECT sql_id AS "sqlId", ROUND(elapsed_time/1e6, 2) AS "elapsedS", executions AS "executions",
              ROUND(elapsed_time/GREATEST(executions,1)/1000, 2) AS "perExecMs",
              SUBSTR(REPLACE(REPLACE(sql_text, CHR(10), ' '), CHR(13), ' '), 1, 140) AS "sqlText"
       FROM v$sqlstats WHERE executions > 0
       ORDER BY elapsed_time DESC FETCH FIRST 10 ROWS ONLY`
    );

    const tablespaces = await q(
      `SELECT tablespace_name AS "name",
              ROUND(used_space*8192/1024/1024, 1) AS "usedMb",
              ROUND(tablespace_size*8192/1024/1024, 1) AS "totalMb",
              ROUND(used_percent, 1) AS "pct"
       FROM dba_tablespace_usage_metrics ORDER BY used_percent DESC`
    );

    const sessRows = await q(`SELECT status AS "status", COUNT(*) AS "cnt" FROM v$session GROUP BY status`);
    const active = num(sessRows.find((r) => r.status === "ACTIVE")?.cnt);
    const inactive = num(sessRows.find((r) => r.status === "INACTIVE")?.cnt);
    const sessUsers = await q(
      `SELECT username AS "user", COUNT(*) AS "cnt" FROM v$session
       WHERE username IS NOT NULL GROUP BY username ORDER BY COUNT(*) DESC FETCH FIRST 6 ROWS ONLY`
    );

    const sga = await q(
      `SELECT name AS "name", ROUND(bytes/1024/1024, 1) AS "mb" FROM v$sgainfo
       WHERE name IN ('Fixed SGA Size','Redo Buffers','Buffer Cache Size','Shared Pool Size',
                      'Large Pool Size','Java Pool Size','Maximum SGA Size') ORDER BY bytes DESC`
    );
    const pga = await q(
      `SELECT name AS "name", ROUND(value/1024/1024, 1) AS "mb" FROM v$pgastat
       WHERE name IN ('total PGA allocated','total PGA inuse','aggregate PGA target parameter','maximum PGA allocated')`
    );

    // --- synthesize advisor findings from thresholds ---
    const advice: { severity: Severity; title: string; detail: string }[] = [];
    const metric = (name: string) => metrics.find((m) => m.name === name);
    const bchr = num(metric("Buffer Cache Hit Ratio")?.value);
    if (metric("Buffer Cache Hit Ratio") && bchr < 90)
      advice.push({ severity: bchr < 80 ? "serious" : "warning", title: "Low buffer cache hit ratio", detail: `Buffer cache hit ratio is ${bchr.toFixed(1)}% (target ≥ 90%). Consider increasing DB_CACHE_SIZE or reviewing full-table-scan-heavy SQL.` });
    const lchr = num(metric("Library Cache Hit Ratio")?.value);
    if (metric("Library Cache Hit Ratio") && lchr < 95)
      advice.push({ severity: "warning", title: "Library cache misses", detail: `Library cache hit ratio is ${lchr.toFixed(1)}% (target ≥ 95%). Often caused by non-shareable SQL — use bind variables instead of literals.` });
    const cpu = num(metric("Host CPU Utilization (%)")?.value);
    if (metric("Host CPU Utilization (%)") && cpu > 85)
      advice.push({ severity: cpu > 95 ? "critical" : "serious", title: "High host CPU utilization", detail: `Host CPU is at ${cpu.toFixed(0)}%. Review the top SQL by elapsed time below for CPU-bound statements.` });
    for (const t of tablespaces) {
      const pct = num(t.pct);
      if (pct > 90) advice.push({ severity: "critical", title: `Tablespace ${t.name} almost full`, detail: `${t.name} is ${pct.toFixed(1)}% used. Add a datafile or enable AUTOEXTEND to avoid ORA-01653.` });
      else if (pct > 80) advice.push({ severity: "serious", title: `Tablespace ${t.name} filling up`, detail: `${t.name} is ${pct.toFixed(1)}% used. Plan to extend it soon.` });
    }
    const topWait = waitEvents[0];
    if (topWait && ["Concurrency", "Contention", "Cluster"].includes(String(topWait.waitClass)))
      advice.push({ severity: "serious", title: `Contention: ${topWait.event}`, detail: `The top wait event is "${topWait.event}" (${topWait.waitClass}), ${num(topWait.timeS).toFixed(0)}s total. Investigate blocking sessions and hot blocks.` });
    if (advice.length === 0 && instance)
      advice.push({ severity: "good", title: "No performance issues detected", detail: "Cache ratios, CPU, tablespace headroom and wait profile are all within healthy thresholds." });

    return {
      available: !!instance,
      privilegeHint: instance
        ? undefined
        : "The dynamic performance views (V$…) are not visible with this user. Connect as SYS/SYSTEM or grant SELECT_CATALOG_ROLE to see DBA metrics.",
      instance,
      metrics,
      waitEvents,
      topSql,
      tablespaces,
      sessions: { active, inactive, total: active + inactive, users: sessUsers },
      sga,
      pga,
      advice,
    };
  } finally {
    await conn.close();
  }
}

/* ---------------- Object dependency explorer ---------------- */

interface DepItem {
  owner?: string;
  name: string;
  type: string;
  /** how the dependency was detected, e.g. "FK ORDERS_CUST_FK" or "text match" */
  via?: string;
  status?: string;
}

interface DepsReport {
  engine: "oracle";
  object: { name: string; type: string; status?: string } | null;
  /** what the object itself depends on (direct) */
  uses: DepItem[];
  /** what directly depends on the object */
  usedBy: DepItem[];
  /** transitive impact: everything that could break, with level + path */
  impact: (DepItem & { level: number; path: string })[];
  note?: string;
}

const fmtPath = (raw: string) => raw.split("~>").map((s) => s.trim()).filter(Boolean).join(" → ");

/** Oracle: real dependency data from the data dictionary (user_/all_dependencies + FK constraints). */
async function oraDeps(c: LiveConnection, name: string): Promise<DepsReport> {
  const conn = await getOraConn(c);
  const n = name.toUpperCase();
  try {
    const obj = (
      await oraRows(
        conn,
        `SELECT object_name AS "name", object_type AS "type", status AS "status"
         FROM user_objects WHERE object_name = :n AND object_type <> 'PACKAGE BODY'
         ORDER BY object_type FETCH FIRST 1 ROWS ONLY`,
        { n }
      )
    )[0];

    const uses = await oraRows(
      conn,
      `SELECT DISTINCT referenced_owner AS "owner", referenced_name AS "name", referenced_type AS "type"
       FROM user_dependencies
       WHERE name = :n AND referenced_name <> :n
       ORDER BY 3, 2`,
      { n }
    );

    const usedBy = await oraRows(
      conn,
      `SELECT DISTINCT d.owner AS "owner", d.name AS "name", d.type AS "type",
              (SELECT MIN(o.status) FROM all_objects o
                WHERE o.owner = d.owner AND o.object_name = d.name AND o.object_type = d.type) AS "status"
       FROM all_dependencies d
       WHERE d.referenced_name = :n AND d.referenced_owner = USER AND d.name <> :n
       ORDER BY 3, 2`,
      { n }
    );

    // FK children: tables whose foreign keys point at this table (not tracked in *_dependencies)
    const fkChildren = await oraRows(
      conn,
      `SELECT a.owner AS "owner", a.table_name AS "name", a.constraint_name AS "via"
       FROM all_constraints a
       JOIN all_constraints r ON a.r_owner = r.owner AND a.r_constraint_name = r.constraint_name
       WHERE a.constraint_type = 'R' AND r.table_name = :n AND r.owner = USER
       ORDER BY 2`,
      { n }
    );

    // FK parents: tables this table's own foreign keys point at
    const fkParents = await oraRows(
      conn,
      `SELECT r.owner AS "owner", r.table_name AS "name", a.constraint_name AS "via"
       FROM all_constraints a
       JOIN all_constraints r ON a.r_owner = r.owner AND a.r_constraint_name = r.constraint_name
       WHERE a.constraint_type = 'R' AND a.table_name = :n AND a.owner = USER
       ORDER BY 2`,
      { n }
    );

    // transitive impact tree (who breaks if this object changes), cycle-safe
    const impactRows = await oraRows(
      conn,
      `SELECT d.owner AS "owner", d.name AS "name", d.type AS "type", LEVEL AS "lvl",
              LTRIM(SYS_CONNECT_BY_PATH(d.name, '~>'), '~>') AS "path",
              (SELECT MIN(o.status) FROM all_objects o
                WHERE o.owner = d.owner AND o.object_name = d.name AND o.object_type = d.type) AS "status"
       FROM all_dependencies d
       START WITH d.referenced_name = :n AND d.referenced_owner = USER
       CONNECT BY NOCYCLE PRIOR d.name = d.referenced_name
                      AND PRIOR d.owner = d.referenced_owner
                      AND PRIOR d.type = d.referenced_type
       ORDER BY LEVEL, d.owner, d.name
       FETCH FIRST 500 ROWS ONLY`,
      { n }
    );

    const impact: DepsReport["impact"] = [];
    const seen = new Set<string>();
    for (const r of impactRows) {
      const key = `${r.owner}.${r.name}.${r.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      impact.push({
        owner: String(r.owner), name: String(r.name), type: String(r.type),
        status: r.status ? String(r.status) : undefined,
        level: numOf(r.lvl),
        path: fmtPath(`${n}~>${r.path}`),
      });
    }
    // FK children are impact too (a column/constraint change hits them), at level 1
    for (const r of fkChildren) {
      const key = `${r.owner}.${r.name}.TABLE`;
      if (seen.has(key)) continue;
      seen.add(key);
      impact.push({
        owner: String(r.owner), name: String(r.name), type: "TABLE", via: `FK ${r.via}`,
        level: 1, path: `${n} → ${r.name}`,
      });
    }

    return {
      engine: "oracle",
      object: obj
        ? { name: String(obj.name), type: String(obj.type), status: obj.status ? String(obj.status) : undefined }
        : null,
      uses: [
        ...uses.map((r) => ({ owner: String(r.owner), name: String(r.name), type: String(r.type) })),
        ...fkParents.map((r) => ({ owner: String(r.owner), name: String(r.name), type: "TABLE", via: `FK ${r.via}` })),
      ],
      usedBy: [
        ...usedBy.map((r) => ({
          owner: String(r.owner), name: String(r.name), type: String(r.type),
          status: r.status ? String(r.status) : undefined,
        })),
        ...fkChildren.map((r) => ({ owner: String(r.owner), name: String(r.name), type: "TABLE", via: `FK ${r.via}` })),
      ],
      impact,
      note: obj
        ? undefined
        : `No object named ${n} in schema ${c.user.toUpperCase()} — results below only cover dependencies visible to this user.`,
    };
  } finally {
    await conn.close();
  }
}

/* ---------------- Code versioning ----------------
 * Every successful CREATE [OR REPLACE] PROCEDURE / FUNCTION / PACKAGE [BODY] /
 * TRIGGER automatically snapshots the object's source into data/versions/ and
 * appends an entry to data/changelog.json. DROPs are logged too. Only code
 * objects are versioned — tables/data are out of scope by design. */

const VERSIONS_DIR = path.join(DATA_DIR, "versions");
const CHANGELOG_FILE = path.join(DATA_DIR, "changelog.json");
const MAX_CHANGELOG = 1000;

interface CodeVersion {
  version: number;
  at: string; // ISO timestamp
  action: "CREATE" | "REPLACE";
  hash: string; // sha1 of the trimmed source — used to skip no-op recompiles
  source: string;
}

interface VersionFile {
  engine: string;
  connKey: string;
  name: string;
  type: string;
  versions: CodeVersion[];
}

interface ChangeLogEntry {
  at: string;
  connId: string;
  connName: string;
  connKey: string;
  engine: string;
  name: string;
  type: string;
  action: "CREATE" | "REPLACE" | "DROP";
  version: number | null; // null for DROP
}

/** What /query reports back when a statement touched a versioned code object. */
export interface VersionedInfo {
  action: "CREATE" | "REPLACE" | "DROP" | "UNCHANGED";
  type: string;
  name: string;
  version: number | null;
}

/** Stable identity for "the same database" across connection re-creates (ids are not stable). */
const connKey = (c: ConnConfig) =>
  [c.engine, c.host, c.port, c.database || "-", c.user]
    .join("_")
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .toLowerCase();

/**
 * `name` and `key` were already scrubbed of path separators; `type` was only
 * whitespace-collapsed, and it reaches here straight from a query string
 * (`/versions/object?type=`). `path.join` resolves `..`, so that was enough to read
 * any `*__*.json` outside data/versions/. Every segment is scrubbed now — the write
 * path can only produce fixed type names anyway, so nothing legitimate changes.
 */
const versionFilePath = (key: string, type: string, name: string) =>
  path.join(
    VERSIONS_DIR,
    `${key}__${type.replace(/\s+/g, "-").replace(/[^A-Za-z0-9_-]/g, "_")}__${name.replace(/[^A-Za-z0-9_$#.-]/g, "_")}.json`
  );

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function appendChangeLog(entry: ChangeLogEntry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const log = readJsonFile<ChangeLogEntry[]>(CHANGELOG_FILE, []);
    log.push(entry);
    fs.writeFileSync(CHANGELOG_FILE, JSON.stringify(log.slice(-MAX_CHANGELOG), null, 2), { mode: 0o600 });
  } catch (e) {
    console.error("Could not persist changelog entry:", e);
  }
}

interface CodeChange {
  action: "CREATE" | "DROP";
  schema?: string;
  type: string; // PROCEDURE | FUNCTION | PACKAGE | PACKAGE BODY | TRIGGER
  name: string;
}

/** Detect a CREATE/DROP of a code object. Returns null for everything else. */
function detectCodeChange(engine: string, sql: string): CodeChange | null {
  const clean = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  const kinds = engine === "oracle" ? "procedure|function|package\\s+body|package|trigger" : "procedure|function|trigger";
  const create = new RegExp(
    `^\\s*create\\s+(?:or\\s+replace\\s+)?(?:editionable\\s+|noneditionable\\s+)?(?:definer\\s*=\\s*\\S+\\s+)?(${kinds})\\s+(?:if\\s+not\\s+exists\\s+)?([\`"]?[\\w$#]+[\`"]?(?:\\.[\`"]?[\\w$#]+[\`"]?)?)`,
    "i"
  );
  const drop = new RegExp(`^\\s*drop\\s+(${kinds})\\s+(?:if\\s+exists\\s+)?([\`"]?[\\w$#]+[\`"]?(?:\\.[\`"]?[\\w$#]+[\`"]?)?)`, "i");
  const m = clean.match(create) ?? clean.match(drop);
  if (!m) return null;
  const action: CodeChange["action"] = /^\s*create/i.test(clean) ? "CREATE" : "DROP";
  const type = m[1].toUpperCase().replace(/\s+/g, " ");
  const parts = m[2].split(".");
  let name = parts[parts.length - 1].replace(/[`"]/g, "");
  if (engine === "oracle" && !/"/.test(m[2])) name = name.toUpperCase();
  const schema = parts.length > 1 ? (parts[0].includes('"') ? parts[0].replace(/"/g, "") : parts[0].toUpperCase()) : undefined;
  return { action, type, name, schema };
}

/** Canonical source as stored by Oracle (user_source keeps line breaks per line). */
async function fetchOraSource(c: LiveConnection, type: string, name: string): Promise<string | null> {
  const conn = await getOraConn(c);
  try {
    const rows = await oraRows(
      conn,
      `SELECT text FROM user_source WHERE name = :n AND type = :t ORDER BY line`,
      { n: name, t: type }
    );
    if (!rows.length) return null;
    return rows.map((r) => String(r.TEXT ?? "")).join("");
  } finally {
    await conn.close();
  }
}

/** Canonical source via SHOW CREATE (name is identifier-safe: regex-restricted + backtick-stripped). */
/** Called after every successful /query. Never throws into the caller's path. */
async function captureCodeVersion(c: LiveConnection, sql: string): Promise<VersionedInfo | null> {
  const change = detectCodeChange(c.engine, sql);
  if (!change) return null;
  const key = connKey(c);
  const now = new Date().toISOString();

  if (change.action === "DROP") {
    appendChangeLog({
      at: now, connId: c.id, connName: c.name, connKey: key, engine: c.engine,
      name: change.name, type: change.type, action: "DROP", version: null,
    });
    return { action: "DROP", type: change.type, name: change.name, version: null };
  }

  let source: string | null = null;
  try {
    source = await fetchOraSource(c, change.type, change.name);
  } catch {
    source = null;
  }
  if (!source) source = sql; // dictionary unavailable → keep the executed statement itself

  const hash = createHash("sha1").update(source.trim()).digest("hex");
  const file = versionFilePath(key, change.type, change.name);
  const vf = readJsonFile<VersionFile>(file, {
    engine: c.engine, connKey: key, name: change.name, type: change.type, versions: [],
  });
  const last = vf.versions[vf.versions.length - 1];
  if (last && last.hash === hash) {
    // re-running the identical source is not a new version and is not logged
    return { action: "UNCHANGED", type: change.type, name: change.name, version: last.version };
  }

  const action: CodeVersion["action"] = vf.versions.length ? "REPLACE" : "CREATE";
  const version = (last?.version ?? 0) + 1;
  vf.versions.push({ version, at: now, action, hash, source });
  fs.mkdirSync(VERSIONS_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(vf, null, 2), { mode: 0o600 });
  appendChangeLog({
    at: now, connId: c.id, connName: c.name, connKey: key, engine: c.engine,
    name: change.name, type: change.type, action, version,
  });
  return { action, type: change.type, name: change.name, version };
}

/** All versioned objects for a connection (summaries — sources stay on disk). */
function listVersionedObjects(c: LiveConnection) {
  const key = connKey(c);
  let files: string[] = [];
  try {
    files = fs.readdirSync(VERSIONS_DIR).filter((f) => f.startsWith(`${key}__`) && f.endsWith(".json"));
  } catch {
    /* no versions dir yet */
  }
  const objects = files
    .map((f) => readJsonFile<VersionFile | null>(path.join(VERSIONS_DIR, f), null))
    .filter((v): v is VersionFile => !!v && v.versions.length > 0)
    .map((v) => {
      const last = v.versions[v.versions.length - 1];
      return {
        name: v.name,
        type: v.type,
        versionCount: v.versions.length,
        latestVersion: last.version,
        latestAt: last.at,
        latestAction: last.action,
      };
    })
    .sort((a, b) => (a.latestAt < b.latestAt ? 1 : -1));
  return { connKey: key, objects };
}

/* ---------------- Object source (real DDL for the Object Editor) ---------------- */

interface ObjectSource {
  owner?: string;
  properties?: ObjectProperties[];
  name: string;
  type: string | null;
  source: string | null;
  /** true when the object belongs to an Oracle-maintained schema (SYS, SYSTEM, XDB…).
   *  The editor shows these read-only: recompiling a dictionary object such as
   *  SYS.STANDARD can leave the instance unusable, and nothing else in the tree
   *  distinguishes one from a user object. */
  systemObject?: boolean;
  /** PACKAGE/TYPE only: the BODY as its own runnable CREATE OR REPLACE (null when no body exists) */
  bodySource?: string | null;
  error?: string;
}

const ORA_CODE_TYPES = new Set(["PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE"]);

/** Fallback for instances where all_users.oracle_maintained can't be read. Not exhaustive —
 *  the dictionary flag is the real answer; this only has to catch the schemas a person
 *  actually connects as by accident. */
const ORA_SYSTEM_SCHEMAS = new Set([
  "SYS", "SYSTEM", "XDB", "CTXSYS", "MDSYS", "ORDSYS", "ORDDATA", "ORDPLUGINS", "OLAPSYS",
  "WMSYS", "LBACSYS", "DVSYS", "DVF", "AUDSYS", "APPQOSSYS", "GSMADMIN_INTERNAL", "OUTLN",
  "DBSNMP", "OJVMSYS", "GGSYS", "ANONYMOUS", "SYSBACKUP", "SYSDG", "SYSKM", "SYSRAC", "DIP",
]);

/** True when the connected schema is Oracle-maintained. Cached on the connection: one
 *  dictionary read per connection, not one per object opened. */
async function oraUserIsSystem(c: LiveConnection, conn: oracledb.Connection): Promise<boolean> {
  if (c.oracleMaintained !== undefined) return c.oracleMaintained;
  if (ORA_SYSTEM_SCHEMAS.has(c.user.toUpperCase())) {
    c.oracleMaintained = true;
    return true;
  }
  // oraRows swallows errors and returns [] — an unreadable/absent column then means
  // "not a system schema", which is the permissive answer, so the name check runs first.
  const rows = await oraRows(conn, `SELECT oracle_maintained FROM all_users WHERE username = USER`);
  c.oracleMaintained = rows.length > 0 && String(rows[0].ORACLE_MAINTAINED) === "Y";
  return c.oracleMaintained;
}

/** DBMS_METADATA names the object types differently from user_objects for a few kinds. */
const ORA_DDL_TYPE: Record<string, string> = {
  "DATABASE LINK": "DB_LINK",
  JOB: "PROCOBJ",
  PROGRAM: "PROCOBJ",
  SCHEDULE: "PROCOBJ",
  "JOB CLASS": "PROCOBJ",
  QUEUE: "AQ_QUEUE",
  "JAVA CLASS": "JAVA_CLASS",
  "JAVA SOURCE": "JAVA_SOURCE",
};
const ddlTypeOf = (type: string) => ORA_DDL_TYPE[type] ?? type.replace(/\s+/g, "_");

/** Rebuild CREATE SEQUENCE from user_sequences (DBMS_METADATA won't emit identity
 *  ISEQ$$_… sequences). Returns null when the sequence isn't in this schema. */
async function oraSequenceDdl(conn: oracledb.Connection, name: string): Promise<string | null> {
  // TO_CHAR everything numeric: MIN/MAX_VALUE are NUMBER(28) and would come back as
  // JS floats in exponent form ("1e+28"), losing the exact integer.
  const rows = await oraRows(
    conn,
    `SELECT TO_CHAR(min_value) min_value, TO_CHAR(max_value) max_value,
            TO_CHAR(increment_by) increment_by, TO_CHAR(cache_size) cache_size,
            cycle_flag, order_flag, TO_CHAR(last_number) last_number
     FROM user_sequences WHERE sequence_name = :n`,
    { n: name }
  );
  if (!rows.length) return null;
  const r = rows[0];
  const cache = Number(r.CACHE_SIZE);
  // identity sequences carry a system name — quote it so the statement parses
  const parts = [
    `CREATE SEQUENCE ${/^[A-Z][A-Z0-9_$#]*$/.test(name) ? name : `"${name}"`}`,
    `  START WITH ${r.LAST_NUMBER}`,
    `  INCREMENT BY ${r.INCREMENT_BY}`,
    `  MINVALUE ${r.MIN_VALUE}`,
    `  MAXVALUE ${r.MAX_VALUE}`,
    cache > 0 ? `  CACHE ${cache}` : `  NOCACHE`,
    String(r.CYCLE_FLAG) === "Y" ? `  CYCLE` : `  NOCYCLE`,
    String(r.ORDER_FLAG) === "Y" ? `  ORDER` : `  NOORDER`,
  ];
  let ddl = parts.join("\n") + ";";

  // if it backs an identity column, that's the real source of truth — point at it
  const idc = await oraRows(
    conn,
    `SELECT table_name, column_name FROM user_tab_identity_cols WHERE sequence_name = :n`,
    { n: name }
  );
  if (idc.length) {
    ddl =
      `-- System-generated sequence backing identity column ${idc[0].TABLE_NAME}.${idc[0].COLUMN_NAME}.\n` +
      `-- It is managed by that column's GENERATED AS IDENTITY clause — this DDL is reconstructed, not from DBMS_METADATA.\n\n` +
      ddl;
  }
  return ddl;
}

async function oraObjectSource(c: LiveConnection, rawName: string, wantType?: string): Promise<ObjectSource> {
  // Oracle identifiers are case-sensitive when they were created quoted. Uppercasing
  // blindly made a lowercase object resolve to a *different* same-named uppercase one
  // (e.g. the synonym "product_catalog_dv" returned the view PRODUCT_CATALOG_DV), so
  // the exact spelling is tried first and the uppercase form is only a fallback.
  const upper = rawName.toUpperCase();
  // empty rather than null: node-oracledb can't infer a bind type for a bare null, and an
  // empty string simply never matches an object_type, so the tie-break degrades to a no-op
  const wt = wantType ? wantType.toUpperCase() : "";
  const conn = await getOraConn(c);
  try {
    const obj = await oraRows(
      conn,
      // exact-case match wins, then the caller's expected type, then the specific type
      // over TABLE (a materialized view also has a TABLE row for its container)
      // NB: bind names avoid Oracle keywords — ":raw" is a datatype and fails to parse
      `SELECT object_name, object_type FROM user_objects
       WHERE object_name IN (:nexact, :nupper) AND object_type NOT IN ('PACKAGE BODY','TYPE BODY')
       ORDER BY CASE WHEN object_name = :nexact THEN 0 ELSE 1 END,
                CASE WHEN object_type = :wtype THEN 0 ELSE 1 END,
                CASE WHEN object_type = 'TABLE' THEN 1 ELSE 0 END
       FETCH FIRST 1 ROWS ONLY`,
      { nexact: rawName, nupper: upper, wtype: wt }
    );
    // everything below the resolution step works on the name as the dictionary spells it
    const name = obj.length ? String(obj[0].OBJECT_NAME) : upper;
    const systemObject = await oraUserIsSystem(c, conn);
    // every exit below returns the object as-found; systemObject is stamped on once
    // at the end so a new branch can't forget it
    const resolve = async (): Promise<ObjectSource> => {
    if (!obj.length) {
      // dropped objects live in the recycle bin under a BIN$ name, so the tree's
      // original_name finds nothing above — report what can still be known about it
      const bin = await oraRows(
        conn,
        `SELECT object_name, original_name, type, droptime, can_undrop, can_purge, space
         FROM user_recyclebin WHERE original_name = :n ORDER BY droptime DESC FETCH FIRST 1 ROWS ONLY`,
        { n: name }
      );
      if (bin.length) {
        const r = bin[0];
        const orig = String(r.ORIGINAL_NAME);
        return {
          name,
          type: `RECYCLEBIN ${String(r.TYPE)}`,
          source: [
            `-- ${r.TYPE} ${orig} is in the recycle bin — it was dropped, so it has no live DDL.`,
            `-- Recycle bin name : ${r.OBJECT_NAME}`,
            `-- Dropped          : ${r.DROPTIME}`,
            `-- Can undrop       : ${r.CAN_UNDROP}   ·   can purge: ${r.CAN_PURGE}   ·   blocks: ${r.SPACE}`,
            ``,
            `-- Restore it:`,
            `FLASHBACK TABLE "${orig}" TO BEFORE DROP;`,
            ``,
            `-- Or remove it permanently:`,
            `-- PURGE TABLE "${orig}";`,
          ].join("\n"),
        };
      }
      // the tree also lists things that aren't objects of this schema (Other Users,
      // objects owned by someone else): say so instead of "not found"
      const usr = await oraRows(conn, `SELECT username, user_id, created FROM all_users WHERE username = :n`, { n: name });
      if (usr.length) {
        const r = usr[0];
        return {
          name,
          type: "USER",
          source: [
            `-- USER ${r.USERNAME}`,
            `-- User id : ${r.USER_ID}`,
            `-- Created : ${r.CREATED}`,
            ``,
            `-- This connection is ${c.user.toUpperCase()}, so this user's DDL (privileges, quotas,`,
            `-- tablespaces) lives in DBA views it can't read. Connect as a DBA to see it.`,
          ].join("\n"),
        };
      }
      const other = await visibleOwnedObjectSource(conn, rawName, wantType);
      if (other) return other;
      return { name, type: null, source: null, error: `${name} was not found in your schema.` };
    }
    const type = String(obj[0].OBJECT_TYPE);

    if (ORA_CODE_TYPES.has(type)) {
      const spec = await oraRows(conn, `SELECT text FROM user_source WHERE name = :n AND type = :t ORDER BY line`, { n: name, t: type });
      const source = `CREATE OR REPLACE ${spec.map((r) => String(r.TEXT ?? "")).join("")}`;
      const bodyType = type === "PACKAGE" ? "PACKAGE BODY" : type === "TYPE" ? "TYPE BODY" : null;
      if (bodyType) {
        // spec and body come back as separate runnable statements so the UI can
        // show/edit/compile them independently (SQL Developer-style SPEC/BODY views)
        const body = await oraRows(conn, `SELECT text FROM user_source WHERE name = :n AND type = :t ORDER BY line`, { n: name, t: bodyType });
        const bodySource = body.length ? `CREATE OR REPLACE ${body.map((r) => String(r.TEXT ?? "")).join("")}` : null;
        return { name, type, source, bodySource };
      }
      return { name, type, source };
    }

    if (type === "VIEW") {
      const v = await oraRows(conn, `SELECT text FROM user_views WHERE view_name = :n`, { n: name });
      if (v.length && v[0].TEXT != null) return { name, type, source: `CREATE OR REPLACE VIEW ${name} AS\n${String(v[0].TEXT)}` };
    }

    // tables, sequences, indexes, synonyms, db links, jobs, … — canonical DDL from the dictionary
    const meta = await oraRows(conn, `SELECT dbms_metadata.get_ddl(:t, :n) AS ddl FROM dual`, { t: ddlTypeOf(type), n: name });
    if (meta.length && meta[0].DDL != null) return { name, type, source: String(meta[0].DDL).trim() };

    // DBMS_METADATA refuses identity-column sequences (ISEQ$$_…) — rebuild the
    // CREATE SEQUENCE from user_sequences and note the column it backs.
    if (type === "SEQUENCE") {
      const built = await oraSequenceDdl(conn, name);
      if (built) return { name, type, source: built };
    }
    return { name, type, source: null, error: `Could not read the DDL of ${type} ${name} (dbms_metadata).` };
    };
    const resolved = await resolve();
    const rows = obj.length ? await oraRows(conn,
      `SELECT ${OBJECT_PROPERTIES_COLUMNS}
       FROM user_objects o WHERE o.object_name = :n AND o.subobject_name IS NULL
         AND (o.object_type = :t OR o.object_type = :bt)
       ORDER BY o.object_type`,
      { n: name, t: resolved.type ?? "", bt: resolved.type === "PACKAGE" || resolved.type === "TYPE" ? `${resolved.type} BODY` : resolved.type ?? "" }
    ) : [];
    const properties = resolved.owner ? resolved.properties : await Promise.all(
      rows.map((row) => withObjectDetails(conn, name, mapObjectProperties(row))),
    );
    return { ...resolved, systemObject, properties };
  } finally {
    await conn.close();
  }
}

/* ---------------- Table designer (Oracle) ---------------- */

interface TableColumnMeta {
  name: string;
  /** canonical full type, e.g. VARCHAR2(50), NUMBER(10,2), DATE */
  dataType: string;
  baseType: string;
  length: number | null;
  precision: number | null;
  scale: number | null;
  nullable: boolean;
  dataDefault: string | null;
  comment: string | null;
  pk: boolean;
  position: number;
}

interface TableIndexMeta {
  name: string;
  columns: string[]; // includes " DESC" suffix on descending columns
  unique: boolean;
  type: string; // NORMAL | BITMAP | FUNCTION-BASED NORMAL | …
  status: string; // VALID | UNUSABLE | N/A
  tablespace: string | null;
  /** backs a PK/UNIQUE constraint — must be dropped via the constraint, not directly */
  constraintBacked: boolean;
  /** Per column: the expression behind a function-based (or DESC) index column, else null. */
  expressions?: (string | null)[];
}

interface TableConstraintMeta {
  name: string;
  type: "P" | "U" | "R" | "C";
  typeLabel: string; // PRIMARY KEY | UNIQUE | FOREIGN KEY | CHECK
  columns: string[];
  status: string; // ENABLED | DISABLED
  validated: string; // VALIDATED | NOT VALIDATED
  refTable: string | null; // FK only
  refColumns: string[]; // FK only
  searchCondition: string | null; // CHECK only (best-effort — LONG)
}

interface TableMeta {
  name: string;
  properties?: ObjectProperties;
  engine: "oracle";
  exists: boolean;
  columns: TableColumnMeta[];
  primaryKey: { name: string; columns: string[] } | null;
  tableComment: string | null;
  indexes: TableIndexMeta[];
  constraints: TableConstraintMeta[];
  error?: string;
}

/** Build the display type string from the dictionary's separate size columns. */
function composeOraType(baseType: string, length: number | null, precision: number | null, scale: number | null): string {
  const t = baseType.toUpperCase();
  if (["VARCHAR2", "CHAR", "NVARCHAR2", "NCHAR", "RAW"].includes(t)) return length ? `${t}(${length})` : t;
  if (t === "NUMBER") {
    if (precision == null) return "NUMBER";
    return scale ? `NUMBER(${precision},${scale})` : `NUMBER(${precision})`;
  }
  if (t === "FLOAT") return precision ? `FLOAT(${precision})` : "FLOAT";
  return t; // DATE, CLOB, BLOB, TIMESTAMP, …
}

const OBJECT_PROPERTIES_COLUMNS = `USER AS owner, o.object_type, o.status, o.object_id,
  TO_CHAR(o.created, 'YYYY-MM-DD HH24:MI:SS') AS created,
  TO_CHAR(o.last_ddl_time, 'YYYY-MM-DD HH24:MI:SS') AS last_ddl_time`;

async function oraTableMeta(c: LiveConnection, rawName: string): Promise<TableMeta> {
  const name = rawName.toUpperCase().replace(/[^A-Z0-9_$#]/g, "");
  const conn = await getOraConn(c);
  try {
    const hit = await oraRows(conn,
      `SELECT ${OBJECT_PROPERTIES_COLUMNS}, t.num_rows,
              TO_CHAR(t.last_analyzed, 'YYYY-MM-DD HH24:MI:SS') AS last_analyzed
       FROM user_tables t LEFT JOIN user_objects o
         ON o.object_name = t.table_name AND o.object_type = 'TABLE' AND o.subobject_name IS NULL
       WHERE t.table_name = :n`,
      { n: name },
    );
    if (!hit.length) {
      return { name, engine: "oracle", exists: false, columns: [], primaryKey: null, tableComment: null, indexes: [], constraints: [], error: `Table ${name} was not found in your schema.` };
    }
    const cols = await oraRows(
      conn,
      `SELECT column_name, data_type, data_length, char_length, data_precision, data_scale, nullable, column_id
       FROM user_tab_columns WHERE table_name = :n ORDER BY column_id`,
      { n: name }
    );
    // DATA_DEFAULT is a LONG column — fetched separately so a LONG hiccup can't drop the whole column list.
    const defs = await oraRows(conn, `SELECT column_name, data_default FROM user_tab_columns WHERE table_name = :n`, { n: name });
    const defMap = new Map(defs.map((d) => [String(d.COLUMN_NAME), d.DATA_DEFAULT == null ? null : String(d.DATA_DEFAULT).trim()]));

    const comm = await oraRows(conn, `SELECT column_name, comments FROM user_col_comments WHERE table_name = :n`, { n: name });
    const comMap = new Map(comm.map((r) => [String(r.COLUMN_NAME), r.COMMENTS == null ? null : String(r.COMMENTS)]));
    // Identity columns (12c+). Their DATA_DEFAULT is the system ISEQ$$_ sequence, which is not portable.
    const identMap = new Map<string, "ALWAYS" | "BY DEFAULT">();
    try {
      const idents = await oraRows(conn, `SELECT column_name, generation_type FROM user_tab_identity_cols WHERE table_name = :n`, { n: name });
      for (const i of idents) identMap.set(String(i.COLUMN_NAME), String(i.GENERATION_TYPE).toUpperCase().startsWith("ALWAYS") ? "ALWAYS" : "BY DEFAULT");
    } catch { /* pre-12c dictionary has no identity view */ }

    const pkRows = await oraRows(
      conn,
      `SELECT uc.constraint_name, cc.column_name
       FROM user_constraints uc JOIN user_cons_columns cc ON cc.constraint_name = uc.constraint_name
       WHERE uc.table_name = :n AND uc.constraint_type = 'P' ORDER BY cc.position`,
      { n: name }
    );
    const pkSet = new Set(pkRows.map((r) => String(r.COLUMN_NAME)));
    const primaryKey = pkRows.length ? { name: String(pkRows[0].CONSTRAINT_NAME), columns: pkRows.map((r) => String(r.COLUMN_NAME)) } : null;

    const tabCom = await oraRows(conn, `SELECT comments FROM user_tab_comments WHERE table_name = :n`, { n: name });

    const columns: TableColumnMeta[] = cols.map((r) => {
      const baseType = String(r.DATA_TYPE);
      // DATA_LENGTH is bytes: an NVARCHAR2(2000) reports 4000, which is not a declarable length.
      // National types are always declared in characters, so take CHAR_LENGTH for those.
      const isNational = /^N(VAR)?CHAR2?$/.test(String(r.DATA_TYPE));
      const length = isNational && Number(r.CHAR_LENGTH) > 0 ? Number(r.CHAR_LENGTH) : r.DATA_LENGTH == null ? null : Number(r.DATA_LENGTH);
      const precision = r.DATA_PRECISION == null ? null : Number(r.DATA_PRECISION);
      const scale = r.DATA_SCALE == null ? null : Number(r.DATA_SCALE);
      const cname = String(r.COLUMN_NAME);
      const charLen = ["VARCHAR2", "CHAR", "NVARCHAR2", "NCHAR", "RAW"].includes(baseType) ? length : null;
      return {
        name: cname,
        baseType,
        length: charLen,
        precision,
        scale,
        dataType: composeOraType(baseType, charLen, precision, scale),
        nullable: String(r.NULLABLE) === "Y",
        dataDefault: identMap.has(cname) ? null : defMap.get(cname) ?? null,
        identity: identMap.get(cname) ?? null,
        comment: comMap.get(cname) ?? null,
        pk: pkSet.has(cname),
        position: Number(r.COLUMN_ID) || 0,
      };
    });

    // ---- indexes ----
    const idxRows = await oraRows(
      conn,
      `SELECT index_name, uniqueness, index_type, status, tablespace_name
       FROM user_indexes WHERE table_name = :n ORDER BY index_name`,
      { n: name }
    );
    const idxColRows = await oraRows(
      conn,
      `SELECT index_name, column_name, column_position, descend
       FROM user_ind_columns WHERE table_name = :n ORDER BY index_name, column_position`,
      { n: name }
    );
    const idxCols = new Map<string, string[]>();
    for (const r of idxColRows) {
      const k = String(r.INDEX_NAME);
      const col = String(r.COLUMN_NAME) + (String(r.DESCEND) === "DESC" ? " DESC" : "");
      (idxCols.get(k) ?? idxCols.set(k, []).get(k)!).push(col);
    }
    // Function-based and DESC index columns show up as hidden SYS_NC…$ columns; the real
    // expression lives in user_ind_expressions (a LONG, hence its own query).
    const idxExprs = new Map<string, Map<number, string>>();
    for (const r of await oraRows(
      conn,
      `SELECT index_name, column_position, column_expression FROM user_ind_expressions WHERE table_name = :n`,
      { n: name }
    )) {
      if (r.COLUMN_EXPRESSION == null) continue;
      const k = String(r.INDEX_NAME);
      (idxExprs.get(k) ?? idxExprs.set(k, new Map()).get(k)!).set(Number(r.COLUMN_POSITION), String(r.COLUMN_EXPRESSION).trim());
    }

    // ---- constraints ----
    const conRows = await oraRows(
      conn,
      `SELECT constraint_name, constraint_type, status, validated, r_constraint_name, index_name
       FROM user_constraints WHERE table_name = :n AND constraint_type IN ('P','U','R','C')
       ORDER BY constraint_type, constraint_name`,
      { n: name }
    );
    const conColRows = await oraRows(
      conn,
      `SELECT constraint_name, column_name, position FROM user_cons_columns WHERE table_name = :n ORDER BY constraint_name, position`,
      { n: name }
    );
    const conCols = new Map<string, string[]>();
    for (const r of conColRows) {
      const k = String(r.CONSTRAINT_NAME);
      (conCols.get(k) ?? conCols.set(k, []).get(k)!).push(String(r.COLUMN_NAME));
    }
    // FK → referenced table + columns
    const fkRefRows = await oraRows(
      conn,
      `SELECT rc.constraint_name AS fk, rk.table_name AS reftab, rk.column_name AS refcol
       FROM user_constraints rc
       JOIN user_cons_columns rk ON rk.constraint_name = rc.r_constraint_name
       WHERE rc.table_name = :n AND rc.constraint_type = 'R'
       ORDER BY rc.constraint_name, rk.position`,
      { n: name }
    );
    const fkRefTable = new Map<string, string>();
    const fkRefCols = new Map<string, string[]>();
    for (const r of fkRefRows) {
      const k = String(r.FK);
      fkRefTable.set(k, String(r.REFTAB));
      (fkRefCols.get(k) ?? fkRefCols.set(k, []).get(k)!).push(String(r.REFCOL));
    }
    // CHECK search conditions (LONG → separate tolerant fetch)
    const chkRows = await oraRows(conn, `SELECT constraint_name, search_condition FROM user_constraints WHERE table_name = :n AND constraint_type = 'C'`, { n: name });
    const chkCond = new Map(chkRows.map((r) => [String(r.CONSTRAINT_NAME), r.SEARCH_CONDITION == null ? null : String(r.SEARCH_CONDITION).trim()]));

    const constraintIndexNames = new Set(conRows.map((r) => (r.INDEX_NAME == null ? "" : String(r.INDEX_NAME))).filter(Boolean));

    const indexes: TableIndexMeta[] = idxRows.map((r) => ({
      name: String(r.INDEX_NAME),
      columns: idxCols.get(String(r.INDEX_NAME)) ?? [],
      unique: String(r.UNIQUENESS) === "UNIQUE",
      type: String(r.INDEX_TYPE ?? "NORMAL"),
      status: String(r.STATUS ?? "N/A"),
      tablespace: r.TABLESPACE_NAME == null ? null : String(r.TABLESPACE_NAME),
      constraintBacked: constraintIndexNames.has(String(r.INDEX_NAME)),
      ...(idxExprs.has(String(r.INDEX_NAME))
        ? { expressions: (idxCols.get(String(r.INDEX_NAME)) ?? []).map((_, i) => idxExprs.get(String(r.INDEX_NAME))!.get(i + 1) ?? null) }
        : {}),
    }));

    const CTYPE: Record<string, string> = { P: "PRIMARY KEY", U: "UNIQUE", R: "FOREIGN KEY", C: "CHECK" };
    const constraints: TableConstraintMeta[] = conRows
      .map((r) => {
        const cname = String(r.CONSTRAINT_NAME);
        const type = String(r.CONSTRAINT_TYPE) as "P" | "U" | "R" | "C";
        return {
          name: cname,
          type,
          typeLabel: CTYPE[type] ?? type,
          columns: conCols.get(cname) ?? [],
          status: String(r.STATUS ?? ""),
          validated: String(r.VALIDATED ?? ""),
          refTable: type === "R" ? fkRefTable.get(cname) ?? null : null,
          refColumns: type === "R" ? fkRefCols.get(cname) ?? [] : [],
          searchCondition: type === "C" ? chkCond.get(cname) ?? null : null,
        };
      })
      // hide system NOT NULL checks — those are managed as column nullability in the Columns tab
      .filter((c) => !(c.type === "C" && c.searchCondition != null && /^"?\w+"?\s+IS\s+NOT\s+NULL$/i.test(c.searchCondition)));

    return {
      name,
      engine: "oracle",
      exists: true,
      properties: hit[0].OBJECT_ID == null ? undefined : { ...mapObjectProperties(hit[0]), tableStatistics: mapTableStatistics(hit[0]) },
      columns,
      primaryKey,
      tableComment: tabCom.length && tabCom[0].COMMENTS != null ? String(tabCom[0].COMMENTS) : null,
      indexes,
      constraints,
    };
  } finally {
    await conn.close();
  }
}

/** Statements the Table Designer is allowed to run — CREATE TABLE (new-table designer), column/PK/comment DDL (ALTER TABLE also covers constraint add/drop/enable/disable) plus index DDL. */
const TABLE_DDL_ALLOWED = /^\s*(CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+SEQUENCE|COMMENT\s+ON\s+(COLUMN|TABLE)|CREATE\s+(UNIQUE\s+|BITMAP\s+)?INDEX|DROP\s+INDEX|ALTER\s+INDEX)\b/i;

interface ApplyStmtResult { sql: string; ok: boolean; error?: string; line?: number; ms?: number; }

/** One JSON line per DDL apply run (Table Designer and schema migration) — what ran, what failed. */
const DDL_APPLY_LOG = path.join(DATA_DIR, "ddl-apply.jsonl");
function logDdlApply(c: LiveConnection, total: number, results: ApplyStmtResult[], continueOnError: boolean, startedAt: Date) {
  const failures = results.filter((r) => !r.ok);
  const applied = results.length - failures.length;
  console.log(`[ddl-apply] ${c.name}: ${applied}/${total} applied, ${failures.length} failed, ${total - results.length} not run (${Date.now() - startedAt.getTime()} ms)`);
  for (const f of failures) console.log(`[ddl-apply]   FAILED ${f.sql.replace(/\s+/g, " ").slice(0, 300)}\n[ddl-apply]     ${f.error}`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(DDL_APPLY_LOG, JSON.stringify({
      at: startedAt.toISOString(), connection: c.name, total, applied, failed: failures.length, notRun: total - results.length, continueOnError,
      statements: results.map((r) => ({ ok: r.ok, ms: r.ms, sql: r.sql.slice(0, 4000), ...(r.ok ? {} : { error: r.error }) })),
    }) + "\n", { mode: 0o600 });
  } catch (e) {
    console.warn(`[ddl-apply] could not write ${DDL_APPLY_LOG}: ${errMsg(e)}`);
  }
}
interface ApplyResult {
  results: ApplyStmtResult[];
  failed: boolean;
  applied: number;
  /** set when the run gave up at an error every later statement of its kind would hit too */
  stopped?: { error: string; sql: string; advice: string; fix?: string };
}

/** What to do about an ORA-01031 on a designer/migration statement. */
function ddlPrivilegeAdvice(sql: string, schema: string): { advice: string; fix?: string } {
  const head = sql.replace(/\s+/g, " ").trim().toUpperCase();
  const priv = /^CREATE SEQUENCE\b/.test(head) ? "CREATE SEQUENCE"
    : /^CREATE TABLE\b/.test(head) ? "CREATE TABLE"
    : null;
  const tail = `Ask a DBA to run it while connected as a privileged user (e.g. SYSTEM), then reconnect the target and apply again. The privilege must be granted directly to ${schema} — one that only comes through a role may not count.`;
  if (priv) return { advice: `${schema} is not allowed to run this kind of statement in the target. ${tail}`, fix: `GRANT ${priv} TO ${schema};` };
  if (/\bFOREIGN KEY\b/.test(head)) {
    return { advice: `The foreign key points at a table ${schema} may not reference. The owner of that table must grant REFERENCES on it directly to ${schema}; then apply again.` };
  }
  if (/^CREATE (UNIQUE |BITMAP )?INDEX\b/.test(head)) {
    return { advice: `${schema} lacks a privilege this statement needs — for a function-based index, EXECUTE on the function it calls, granted directly. ${tail}` };
  }
  return { advice: `${schema} is not allowed to change this object. It can only alter, comment on or drop objects it owns: check that the target connection logs in as the schema that owns the table, or ask a DBA for the missing privilege. Then reconnect and apply again.` };
}

/**
 * Run designer-generated DDL sequentially on one connection. Stops at the first failure unless
 * `continueOnError` — the schema migration's opt-in, where one bad statement out of hundreds
 * should not hold back the independent ones (every failure is still reported).
 */
async function oraApplyTableDdl(c: LiveConnection, statements: string[], continueOnError = false): Promise<ApplyResult> {
  const conn = await getOraConn(c);
  const results: ApplyStmtResult[] = [];
  let stopped: ApplyResult["stopped"];
  const startedAt = new Date();
  const todo = statements.map((raw) => raw.trim().replace(/;\s*$/, "")).filter(Boolean);
  try {
    for (const sql of todo) {
      const t0 = Date.now();
      try {
        await conn.execute(sql, [], { autoCommit: true });
        results.push({ sql, ok: true, ms: Date.now() - t0 });
      } catch (e) {
        results.push({ sql, ok: false, error: withNetworkHint(errMsg(e), c.host), line: oraErrorLine(e, sql), ms: Date.now() - t0 });
        // A missing privilege belongs to the account, not to this statement: the rest would
        // mostly fail the same way, so stop even when asked to continue and say what to grant.
        if (/ORA-01031/.test(errMsg(e))) {
          stopped = { error: errMsg(e), sql, ...ddlPrivilegeAdvice(sql, c.user.toUpperCase()) };
          break;
        }
        if (!continueOnError) break; // Oracle DDL auto-commits each statement — stop so we don't push past a failure
      }
    }
  } finally {
    await conn.close();
    logDdlApply(c, todo.length, results, continueOnError, startedAt);
  }
  return { results, failed: results.some((r) => !r.ok), applied: results.filter((r) => r.ok).length, ...(stopped ? { stopped } : {}) };
}

/* ---------------- Table statistics (Oracle, DBMS_STATS) ---------------- */

interface TableStats {
  table: { numRows: number | null; blocks: number | null; avgRowLen: number | null; lastAnalyzed: string | null; stale: boolean; locked: boolean } | null;
  columns: { name: string; numDistinct: number | null; numNulls: number | null; histogram: string; lastAnalyzed: string | null }[];
  indexes: { name: string; numRows: number | null; distinctKeys: number | null; leafBlocks: number | null; clusteringFactor: number | null; lastAnalyzed: string | null; stale: boolean }[];
}

const isoOrNull = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

async function oraTableStats(c: LiveConnection, rawName: string): Promise<TableStats> {
  const name = rawName.toUpperCase().replace(/[^A-Z0-9_$#]/g, "");
  const conn = await getOraConn(c);
  try {
    const t = await oraRows(
      conn,
      `SELECT num_rows, blocks, avg_row_len, last_analyzed, stale_stats, stattype_locked
       FROM user_tab_statistics WHERE table_name = :n AND object_type = 'TABLE'`,
      { n: name }
    );
    const table = t.length
      ? {
          numRows: t[0].NUM_ROWS == null ? null : Number(t[0].NUM_ROWS),
          blocks: t[0].BLOCKS == null ? null : Number(t[0].BLOCKS),
          avgRowLen: t[0].AVG_ROW_LEN == null ? null : Number(t[0].AVG_ROW_LEN),
          lastAnalyzed: isoOrNull(t[0].LAST_ANALYZED),
          stale: String(t[0].STALE_STATS ?? "") === "YES",
          locked: t[0].STATTYPE_LOCKED != null,
        }
      : null;

    const cols = await oraRows(
      conn,
      `SELECT column_name, num_distinct, num_nulls, histogram, last_analyzed
       FROM user_tab_col_statistics WHERE table_name = :n ORDER BY column_name`,
      { n: name }
    );
    const columns = cols.map((r) => ({
      name: String(r.COLUMN_NAME),
      numDistinct: r.NUM_DISTINCT == null ? null : Number(r.NUM_DISTINCT),
      numNulls: r.NUM_NULLS == null ? null : Number(r.NUM_NULLS),
      histogram: String(r.HISTOGRAM ?? "NONE"),
      lastAnalyzed: isoOrNull(r.LAST_ANALYZED),
    }));

    const idx = await oraRows(
      conn,
      `SELECT index_name, num_rows, distinct_keys, leaf_blocks, clustering_factor, last_analyzed, stale_stats
       FROM user_ind_statistics WHERE table_name = :n ORDER BY index_name`,
      { n: name }
    );
    const indexes = idx.map((r) => ({
      name: String(r.INDEX_NAME),
      numRows: r.NUM_ROWS == null ? null : Number(r.NUM_ROWS),
      distinctKeys: r.DISTINCT_KEYS == null ? null : Number(r.DISTINCT_KEYS),
      leafBlocks: r.LEAF_BLOCKS == null ? null : Number(r.LEAF_BLOCKS),
      clusteringFactor: r.CLUSTERING_FACTOR == null ? null : Number(r.CLUSTERING_FACTOR),
      lastAnalyzed: isoOrNull(r.LAST_ANALYZED),
      stale: String(r.STALE_STATS ?? "") === "YES",
    }));

    return { table, columns, indexes };
  } finally {
    await conn.close();
  }
}

type StatsAction = "gather" | "delete" | "lock" | "unlock";

/** Run a DBMS_STATS action against one table (bind-safe). */
async function oraTableStatsAction(c: LiveConnection, rawName: string, action: StatsAction): Promise<void> {
  const name = rawName.toUpperCase().replace(/[^A-Z0-9_$#]/g, "");
  const plsql: Record<StatsAction, string> = {
    gather: `BEGIN DBMS_STATS.GATHER_TABLE_STATS(ownname => USER, tabname => :n, cascade => TRUE); END;`,
    delete: `BEGIN DBMS_STATS.DELETE_TABLE_STATS(ownname => USER, tabname => :n); END;`,
    lock: `BEGIN DBMS_STATS.LOCK_TABLE_STATS(ownname => USER, tabname => :n); END;`,
    unlock: `BEGIN DBMS_STATS.UNLOCK_TABLE_STATS(ownname => USER, tabname => :n); END;`,
  };
  const conn = await getOraConn(c);
  try {
    await conn.execute(plsql[action], { n: name }, { autoCommit: true });
  } finally {
    await conn.close();
  }
}

/** Sanitize an Oracle identifier for safe inlining into DDL (uppercased, only legal chars). */
const oraIdent = (s: string): string => String(s).toUpperCase().replace(/[^A-Z0-9_$#]/g, "");

interface TableStorage {
  table: {
    tablespace: string | null;
    sizeBytes: number | null;
    blocks: number | null;
    extents: number | null;
    pctFree: number | null;
    iniTrans: number | null;
    logging: boolean | null;
    compression: string | null; // 'ENABLED' | 'DISABLED'
    compressFor: string | null; // e.g. 'ADVANCED', 'BASIC'
    partitioned: boolean;
    numRows: number | null;
    avgRowLen: number | null;
  } | null;
  indexes: { name: string; tablespace: string | null; sizeBytes: number | null; status: string; compression: string | null }[];
  tablespaces: { name: string; blockSize: number | null; status: string; contents: string | null }[];
}

async function oraTableStorage(c: LiveConnection, rawName: string): Promise<TableStorage> {
  const name = oraIdent(rawName);
  const conn = await getOraConn(c);
  try {
    const t = await oraRows(
      conn,
      `SELECT tablespace_name, pct_free, ini_trans, logging, compression, compress_for,
              num_rows, blocks, avg_row_len, partitioned
       FROM user_tables WHERE table_name = :n`,
      { n: name }
    );
    const seg = await oraRows(
      conn,
      `SELECT SUM(bytes) AS bytes, SUM(blocks) AS blocks, SUM(extents) AS extents
       FROM user_segments WHERE segment_name = :n AND segment_type IN ('TABLE', 'TABLE PARTITION')`,
      { n: name }
    );
    const table = t.length
      ? {
          tablespace: t[0].TABLESPACE_NAME == null ? null : String(t[0].TABLESPACE_NAME),
          sizeBytes: seg.length && seg[0].BYTES != null ? Number(seg[0].BYTES) : null,
          blocks: seg.length && seg[0].BLOCKS != null ? Number(seg[0].BLOCKS) : null,
          extents: seg.length && seg[0].EXTENTS != null ? Number(seg[0].EXTENTS) : null,
          pctFree: t[0].PCT_FREE == null ? null : Number(t[0].PCT_FREE),
          iniTrans: t[0].INI_TRANS == null ? null : Number(t[0].INI_TRANS),
          logging: t[0].LOGGING == null ? null : String(t[0].LOGGING) === "YES",
          compression: t[0].COMPRESSION == null ? null : String(t[0].COMPRESSION),
          compressFor: t[0].COMPRESS_FOR == null ? null : String(t[0].COMPRESS_FOR),
          partitioned: String(t[0].PARTITIONED ?? "NO") === "YES",
          numRows: t[0].NUM_ROWS == null ? null : Number(t[0].NUM_ROWS),
          avgRowLen: t[0].AVG_ROW_LEN == null ? null : Number(t[0].AVG_ROW_LEN),
        }
      : null;

    const idx = await oraRows(
      conn,
      `SELECT i.index_name, i.tablespace_name, i.status, i.compression,
              (SELECT SUM(s.bytes) FROM user_segments s WHERE s.segment_name = i.index_name) AS bytes
       FROM user_indexes i WHERE i.table_name = :n ORDER BY i.index_name`,
      { n: name }
    );
    const indexes = idx.map((r) => ({
      name: String(r.INDEX_NAME),
      tablespace: r.TABLESPACE_NAME == null ? null : String(r.TABLESPACE_NAME),
      sizeBytes: r.BYTES == null ? null : Number(r.BYTES),
      status: String(r.STATUS ?? ""),
      compression: r.COMPRESSION == null ? null : String(r.COMPRESSION),
    }));

    const ts = await oraRows(
      conn,
      `SELECT tablespace_name, block_size, status, contents FROM user_tablespaces ORDER BY tablespace_name`
    );
    const tablespaces = ts.map((r) => ({
      name: String(r.TABLESPACE_NAME),
      blockSize: r.BLOCK_SIZE == null ? null : Number(r.BLOCK_SIZE),
      status: String(r.STATUS ?? ""),
      contents: r.CONTENTS == null ? null : String(r.CONTENTS),
    }));

    return { table, indexes, tablespaces };
  } finally {
    await conn.close();
  }
}

type StorageAction = "move" | "shrink" | "logging" | "rebuildIndexes" | "rebuildIndex";
type StorageCompression = "KEEP" | "NONE" | "BASIC" | "ADVANCED";
interface StorageParams {
  tablespace?: string;
  compression?: StorageCompression;
  on?: boolean;
  index?: string;
}

/** Build + run a storage/tablespace maintenance action (Oracle DDL, one statement at a time, stop on first error). */
async function oraTableStorageAction(
  c: LiveConnection,
  rawName: string,
  action: StorageAction,
  params: StorageParams
): Promise<{ statements: string[]; note?: string }> {
  const name = oraIdent(rawName);
  const conn = await getOraConn(c);
  try {
    const stmts: string[] = [];
    let note: string | undefined;
    switch (action) {
      case "move": {
        let sql = `ALTER TABLE ${name} MOVE`;
        if (params.tablespace) sql += ` TABLESPACE ${oraIdent(params.tablespace)}`;
        if (params.compression === "NONE") sql += ` NOCOMPRESS`;
        else if (params.compression === "BASIC") sql += ` ROW STORE COMPRESS BASIC`;
        else if (params.compression === "ADVANCED") sql += ` ROW STORE COMPRESS ADVANCED`;
        stmts.push(sql);
        note = "A MOVE can leave this table's indexes UNUSABLE — use “Rebuild all indexes” below afterwards.";
        break;
      }
      case "shrink":
        stmts.push(`ALTER TABLE ${name} ENABLE ROW MOVEMENT`);
        stmts.push(`ALTER TABLE ${name} SHRINK SPACE`);
        break;
      case "logging":
        stmts.push(`ALTER TABLE ${name} ${params.on ? "LOGGING" : "NOLOGGING"}`);
        break;
      case "rebuildIndexes": {
        const rows = await oraRows(conn, `SELECT index_name FROM user_indexes WHERE table_name = :n ORDER BY index_name`, { n: name });
        for (const r of rows) stmts.push(`ALTER INDEX ${oraIdent(String(r.INDEX_NAME))} REBUILD`);
        if (!stmts.length) note = "No indexes to rebuild on this table.";
        break;
      }
      case "rebuildIndex": {
        if (!params.index) throw new Error("Missing index name for rebuild.");
        // The confirmation the user approved named *this table*. `index` arrives in the
        // request body, so without this check the call could rebuild any index in the
        // schema while the dialog said something else. oraIdent makes injection
        // impossible; it does not make the target honest.
        const idx = oraIdent(params.index);
        const owned = await oraRows(conn, `SELECT index_name FROM user_indexes WHERE table_name = :n AND index_name = :i`, { n: name, i: idx });
        if (!owned.length) throw new Error(`Index ${idx} does not belong to ${name}.`);
        let sql = `ALTER INDEX ${idx} REBUILD`;
        if (params.tablespace) sql += ` TABLESPACE ${oraIdent(params.tablespace)}`;
        stmts.push(sql);
        break;
      }
    }
    for (const sql of stmts) await conn.execute(sql, [], { autoCommit: true });
    return { statements: stmts, note };
  } finally {
    await conn.close();
  }
}

/* ---------------- Optimization advisor ---------------- */

const fmtBytesSrv = (n: number): string => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
};

type AdvisorSeverity = "high" | "medium" | "low" | "info";
type AdvisorCategory = "primaryKey" | "indexes" | "statistics" | "compression" | "partitioning" | "chainedRows" | "systemObject";
/** One-click remediation: routed to an existing endpoint by kind (ddl→apply, stats→gather, storage→move). */
interface AdvisorFix {
  kind: "ddl" | "stats" | "storage";
  statements?: string[]; // kind === "ddl" (runs through the table/apply allow-list)
  action?: "gather" | "move";
  compression?: StorageCompression; // kind === "storage"
  label: string;
}
interface AdvisorFinding {
  id: string;
  category: AdvisorCategory;
  severity: AdvisorSeverity;
  title: string;
  detail: string;
  benefit: string;
  fix?: AdvisorFix;
}
interface TableAdvisor {
  table: string;
  exists: boolean;
  findings: AdvisorFinding[];
  summary: { high: number; medium: number; low: number; info: number };
  analyzedAt: string;
}

const COMPRESSION_MIN_BYTES = 1024 * 1024; // only suggest compression above ~1 MB of allocated segment
const PARTITION_MIN_ROWS = 2_000_000; // only flag partitioning above ~2M rows

/** Table names Oracle generates for something else (see ORA_SYSGEN_TABLE for the SQL form). */
const SYSGEN_NAME_RE = /^(DR[$#]|MLOG\$|RUPD\$)/;

/** Is this table an implementation detail — text-index internals or an mview container? */
async function oraTableIsSystemGenerated(conn: oracledb.Connection, name: string): Promise<boolean> {
  if (SYSGEN_NAME_RE.test(name)) return true;
  return (await oraRows(conn, `SELECT 1 AS x FROM user_mviews WHERE mview_name = :n`, { n: name })).length > 0;
}

/** Read-only analysis of one table's schema/stats/storage → prioritized findings with one-click fixes. */
async function oraTableAdvisor(c: LiveConnection, rawName: string): Promise<TableAdvisor> {
  const name = oraIdent(rawName);
  const analyzedAt = new Date().toISOString();
  const conn = await getOraConn(c);
  try {
    const trows = await oraRows(
      conn,
      `SELECT num_rows, blocks, avg_row_len, chain_cnt, compression, compress_for,
              partitioned, last_analyzed, pct_free
       FROM user_tables WHERE table_name = :n`,
      { n: name }
    );
    if (!trows.length) {
      return { table: name, exists: false, findings: [], summary: { high: 0, medium: 0, low: 0, info: 0 }, analyzedAt };
    }
    // Oracle owns the shape of these: a DR$…$I text-index table has no primary key
    // because Oracle Text did not give it one, and "add a PK" is not advice anyone
    // should act on. Say what the object is and stop, rather than emit findings whose
    // only honest resolution is "ignore this".
    if (await oraTableIsSystemGenerated(conn, name)) {
      const isText = SYSGEN_NAME_RE.test(name);
      return {
        table: name, exists: true, analyzedAt,
        summary: { high: 0, medium: 0, low: 0, info: 1 },
        findings: [{
          id: "system-generated", category: "systemObject", severity: "info",
          title: "Oracle-managed object — not analysed",
          detail: isText
            ? `${name} is generated and maintained by Oracle (an Oracle Text index or materialized-view log stores its data here). Its structure follows the index, not your data model.`
            : `${name} is the container table of a materialized view. Its structure comes from the view's query.`,
          benefit: isText
            ? "Tune the index or the log through the object that owns it; changing this table directly can break it."
            : "Change the materialized view's definition instead — the container follows it.",
        }],
      };
    }
    const t = trows[0];
    const numRows = t.NUM_ROWS == null ? null : Number(t.NUM_ROWS);
    const chainCnt = t.CHAIN_CNT == null ? null : Number(t.CHAIN_CNT);
    const compression = String(t.COMPRESSION ?? "");
    const partitioned = String(t.PARTITIONED ?? "NO") === "YES";
    const lastAnalyzed = t.LAST_ANALYZED;

    const segRows = await oraRows(
      conn,
      `SELECT SUM(bytes) AS bytes FROM user_segments WHERE segment_name = :n AND segment_type IN ('TABLE','TABLE PARTITION')`,
      { n: name }
    );
    const segBytes = segRows.length && segRows[0].BYTES != null ? Number(segRows[0].BYTES) : null;

    const statRows = await oraRows(
      conn,
      `SELECT stale_stats FROM user_tab_statistics WHERE table_name = :n AND object_type = 'TABLE'`,
      { n: name }
    );
    const stale = statRows.length ? String(statRows[0].STALE_STATS ?? "") === "YES" : false;
    const hasStats = lastAnalyzed != null || numRows != null;

    const pkRows = await oraRows(conn, `SELECT constraint_name FROM user_constraints WHERE table_name = :n AND constraint_type = 'P'`, { n: name });
    const hasPk = pkRows.length > 0;

    const idxRows = await oraRows(conn, `SELECT index_name, uniqueness FROM user_indexes WHERE table_name = :n`, { n: name });
    const idxColRows = await oraRows(
      conn,
      `SELECT index_name, column_name, column_position FROM user_ind_columns WHERE table_name = :n ORDER BY index_name, column_position`,
      { n: name }
    );
    const idxCols = new Map<string, string[]>();
    for (const r of idxColRows) {
      const k = String(r.INDEX_NAME);
      (idxCols.get(k) ?? idxCols.set(k, []).get(k)!).push(String(r.COLUMN_NAME));
    }
    const uniqueOf = new Map(idxRows.map((r) => [String(r.INDEX_NAME), String(r.UNIQUENESS) === "UNIQUE"]));

    const cbRows = await oraRows(conn, `SELECT index_name FROM user_constraints WHERE table_name = :n AND index_name IS NOT NULL`, { n: name });
    const constraintBacked = new Set(cbRows.map((r) => String(r.INDEX_NAME)));

    const fkRows = await oraRows(conn, `SELECT constraint_name FROM user_constraints WHERE table_name = :n AND constraint_type = 'R'`, { n: name });
    const fkNames = new Set(fkRows.map((r) => String(r.CONSTRAINT_NAME)));
    const fkColRows = await oraRows(
      conn,
      `SELECT constraint_name, column_name, position FROM user_cons_columns WHERE table_name = :n ORDER BY constraint_name, position`,
      { n: name }
    );
    const fkCols = new Map<string, string[]>();
    for (const r of fkColRows) {
      const k = String(r.CONSTRAINT_NAME);
      if (!fkNames.has(k)) continue;
      (fkCols.get(k) ?? fkCols.set(k, []).get(k)!).push(String(r.COLUMN_NAME));
    }

    const allIdxColLists = [...idxCols.values()];
    const fkCovered = (cols: string[]) => allIdxColLists.some((ic) => cols.every((col, i) => ic[i] === col));

    const findings: AdvisorFinding[] = [];

    // 1. Missing primary key (no safe auto-fix — columns are a human choice)
    if (!hasPk) {
      findings.push({
        id: "missing-pk",
        category: "primaryKey",
        severity: "high",
        title: "No primary key",
        detail: `${name} has no primary key, so rows can't be uniquely identified and the optimizer loses a guaranteed-unique access path.`,
        benefit: "Add a primary key (Design tab) so rows are uniquely addressable and plans improve.",
      });
    }

    // 2. Missing / stale optimizer statistics
    if (!hasStats) {
      findings.push({
        id: "no-stats",
        category: "statistics",
        severity: "high",
        title: "No optimizer statistics",
        detail: `${name} has never had statistics gathered — the optimizer falls back to dynamic sampling and row counts are unknown.`,
        benefit: "Gather statistics so the optimizer can estimate cardinality and pick good plans.",
        fix: { kind: "stats", action: "gather", label: "Gather statistics" },
      });
    } else if (stale) {
      findings.push({
        id: "stale-stats",
        category: "statistics",
        severity: "medium",
        title: "Statistics are stale",
        detail: `${name} changed significantly since statistics were last gathered${lastAnalyzed ? ` (${isoOrNull(lastAnalyzed)})` : ""}.`,
        benefit: "Re-gather statistics to keep cardinality estimates accurate.",
        fix: { kind: "stats", action: "gather", label: "Gather statistics" },
      });
    }

    // 3. Foreign keys with no leading index
    for (const [cname, cols] of fkCols) {
      if (!cols.length || fkCovered(cols)) continue;
      const ixName = oraIdent(`${name}_${cols.join("_")}_FK_IX`).slice(0, 30);
      findings.push({
        id: `fk-no-index:${cname}`,
        category: "indexes",
        severity: "medium",
        title: `Unindexed foreign key ${cname}`,
        detail: `FK ${cname} (${cols.join(", ")}) has no leading index — unindexed FKs can cause table-level lock contention on parent DML and slow joins.`,
        benefit: "Create a covering index to avoid lock escalation and speed up joins.",
        fix: { kind: "ddl", statements: [`CREATE INDEX ${ixName} ON ${name} (${cols.map(oraIdent).join(", ")})`], label: "Create index" },
      });
    }

    // 4. Redundant indexes (non-unique, non-constraint index that is a strict leading prefix of another)
    for (const [ixName, cols] of idxCols) {
      if (!cols.length || uniqueOf.get(ixName) || constraintBacked.has(ixName)) continue;
      const wider = [...idxCols.entries()].find(
        ([other, ocols]) => other !== ixName && ocols.length > cols.length && cols.every((col, i) => ocols[i] === col)
      );
      if (wider) {
        findings.push({
          id: `redundant-index:${ixName}`,
          category: "indexes",
          severity: "low",
          title: `Redundant index ${ixName}`,
          detail: `${ixName} (${cols.join(", ")}) is a leading prefix of ${wider[0]} (${wider[1].join(", ")}) — the wider index already covers it.`,
          benefit: "Drop the redundant index to cut storage and per-DML maintenance cost.",
          fix: { kind: "ddl", statements: [`DROP INDEX ${oraIdent(ixName)}`], label: "Drop index" },
        });
      }
    }

    // 5. Chained / migrated rows (chain_cnt is only populated by ANALYZE, so this fires rarely)
    if (chainCnt != null && chainCnt > 0 && !partitioned) {
      findings.push({
        id: "chained-rows",
        category: "chainedRows",
        severity: "medium",
        title: "Chained or migrated rows",
        detail: `${name} reports ${chainCnt.toLocaleString("en")} chained/migrated row(s); each one costs an extra block read on access.`,
        benefit: "Reorganize the table (ALTER TABLE MOVE) to eliminate row chaining.",
        fix: { kind: "storage", action: "move", compression: "KEEP", label: "Reorganize (MOVE)" },
      });
    }

    // 6. Compression opportunity (uncompressed, non-trivial segment)
    if (compression && compression !== "ENABLED" && !partitioned && segBytes != null && segBytes >= COMPRESSION_MIN_BYTES) {
      findings.push({
        id: "no-compression",
        category: "compression",
        severity: "low",
        title: "Table is not compressed",
        detail: `${name} is ${fmtBytesSrv(segBytes)} and uncompressed — advanced row compression typically shrinks tables 2–4×.`,
        benefit: "Enable advanced compression to save storage and reduce I/O (offline MOVE; rebuild indexes after).",
        fix: { kind: "storage", action: "move", compression: "ADVANCED", label: "Compress (MOVE ADVANCED)" },
      });
    }

    // 7. Large unpartitioned table (no auto-fix — partition key/strategy is a design decision)
    if (!partitioned && numRows != null && numRows >= PARTITION_MIN_ROWS) {
      findings.push({
        id: "partition-candidate",
        category: "partitioning",
        severity: "info",
        title: "Large unpartitioned table",
        detail: `${name} has ~${numRows.toLocaleString("en")} rows and is not partitioned.`,
        benefit: "Consider range/list/hash partitioning for partition pruning and easier maintenance.",
      });
    }

    const order: AdvisorSeverity[] = ["high", "medium", "low", "info"];
    findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
    const summary = { high: 0, medium: 0, low: 0, info: 0 };
    for (const f of findings) summary[f.severity]++;

    return { table: name, exists: true, findings, summary, analyzedAt };
  } finally {
    await conn.close();
  }
}

/* ---------------- One-click maintenance ---------------- */

type MaintenanceAction = "gatherStats" | "rebuildIndexes" | "reorg" | "shrink" | "analyze" | "validateConstraints";

/** Run a single one-click maintenance operation, reusing the stats/storage helpers where they overlap. */
async function oraTableMaintenance(
  c: LiveConnection,
  rawName: string,
  action: MaintenanceAction
): Promise<{ statements: string[]; note?: string }> {
  const name = oraIdent(rawName);
  switch (action) {
    case "gatherStats":
      await oraTableStatsAction(c, name, "gather");
      return { statements: [`DBMS_STATS.GATHER_TABLE_STATS(USER, '${name}', cascade => TRUE)`], note: "Optimizer statistics refreshed." };
    case "rebuildIndexes":
      return oraTableStorageAction(c, name, "rebuildIndexes", {});
    case "reorg":
      return oraTableStorageAction(c, name, "move", { compression: "KEEP" });
    case "shrink":
      return oraTableStorageAction(c, name, "shrink", {});
    case "analyze": {
      const conn = await getOraConn(c);
      try {
        const sql = `ANALYZE TABLE ${name} VALIDATE STRUCTURE CASCADE`;
        await conn.execute(sql, [], { autoCommit: true });
        return { statements: [sql], note: "No structural corruption found in the table or its indexes." };
      } finally {
        await conn.close();
      }
    }
    case "validateConstraints": {
      const conn = await getOraConn(c);
      try {
        const rows = await oraRows(
          conn,
          `SELECT constraint_name FROM user_constraints WHERE table_name = :n AND status = 'ENABLED' AND validated = 'NOT VALIDATED' ORDER BY constraint_name`,
          { n: name }
        );
        if (!rows.length) return { statements: [], note: "All enabled constraints are already validated." };
        const stmts = rows.map((r) => `ALTER TABLE ${name} ENABLE VALIDATE CONSTRAINT ${oraIdent(String(r.CONSTRAINT_NAME))}`);
        for (const sql of stmts) await conn.execute(sql, [], { autoCommit: true });
        return { statements: stmts, note: `${stmts.length} constraint(s) validated.` };
      } finally {
        await conn.close();
      }
    }
  }
}

function oraPrepare(sql: string): string {
  const isPlsql =
    /^\s*(begin|declare)\b/i.test(sql) ||
    /^\s*create(\s+or\s+replace)?(\s+editionable|\s+noneditionable)?\s+(procedure|function|package|trigger|type)\b/i.test(sql);
  if (isPlsql) return sql;
  return sql.replace(/;\s*$/, "");
}

const worksheetSessions = new WorksheetSessions<oracledb.Connection>();
setInterval(() => { void worksheetSessions.expire(); }, 60_000).unref();

async function oraQuery(c: LiveConnection, sql: string, session?: oracledb.Connection): Promise<QueryOutcome> {
  const conn = session ?? await getOraConn(c);
  try {
    const target = describeTarget(sql);
    if (target) {
      // Parsing a SELECT resolves schema names and synonyms in the worksheet's own
      // session without fetching table data or committing a pending transaction.
      const info = await conn.getStatementInfo(`SELECT * FROM ${target} WHERE 1 = 0`);
      const rows = describeRows(info.metaData ?? []);
      return { resultKind: 'describe', columns: ['Name', 'Null?', 'Type'], rows, rowsReturned: rows.length };
    }
    const { result, ...output } = await withDbmsOutput(conn, () => conn.execute(oraPrepare(sql), [], {
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      maxRows: MAX_ROWS + 1,
      autoCommit: !session,
    }));
    if (result.rows) {
      return {
        ...output,
        columns: (result.metaData ?? []).map((m) => m.name),
        rows: (result.rows as unknown[][]).slice(0, MAX_ROWS).map((r) => r.map(mapVal)),
        rowsReturned: result.rows.length > MAX_ROWS ? MAX_ROWS : result.rows.length,
        truncated: result.rows.length > MAX_ROWS,
      };
    }
    const affected = result.rowsAffected ?? 0;
    return {
      ...output,
      columns: ["RESULT"],
      rows: [[`${affected} row(s) affected`]],
      rowsReturned: affected,
    };
  } finally {
    if (!session) await conn.close();
  }
}

/** Scheduler keeps textual job output in a CLOB and its error/output streams in BLOBs.
 * Fetch the BLOBs as Buffers here so they can be rendered instead of the generic query
 * endpoint's deliberately-safe `[BLOB]` placeholder. */
async function oraJobRunOutput(c: LiveConnection, logId: number) {
  const conn = await getOraConn(c);
  try {
    const result = await conn.execute<Record<string, unknown>>(
      `SELECT DBMS_LOB.SUBSTR(output, 32767, 1) AS output,
              DBMS_LOB.SUBSTR(binary_errors, 32767, 1) AS binary_errors,
              DBMS_LOB.SUBSTR(binary_output, 32767, 1) AS binary_output
         FROM user_scheduler_job_run_details
        WHERE log_id = :logId`,
      { logId },
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchInfo: {
          BINARY_ERRORS: { type: oracledb.BUFFER },
          BINARY_OUTPUT: { type: oracledb.BUFFER },
        },
      }
    );
    const row = result.rows?.[0];
    if (!row) return null;
    const content = (value: unknown) =>
      value == null ? null : Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    return {
      output: content(row.OUTPUT),
      binaryErrors: content(row.BINARY_ERRORS),
      binaryOutput: content(row.BINARY_OUTPUT),
    };
  } finally {
    await conn.close();
  }
}

/** Compute a 1-based error line from Oracle's character offset into the statement. */
function oraErrorLine(e: unknown, sql: string): number {
  const off = (e as { offset?: number }).offset;
  if (typeof off !== "number" || off <= 0) return 1;
  return sql.slice(0, off).split("\n").length;
}

/* ---------------- Explain Plan ---------------- */

export interface ExplainNode {
  op: string;
  object?: string;
  cost: number;
  rows: number;
  bytes: string;
  note?: string;
  children?: ExplainNode[];
}

export interface ExplainResult {
  engine: "oracle";
  plan: ExplainNode | null;
  totalCost: number;
  note?: string;
  error?: { message: string; code: string; line: number; helpUrl?: string } | null;
}

/** Format a raw byte count into a compact human string ("12 MB"); "" for empty/zero. */
function fmtBytes(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!n || n <= 0 || !isFinite(n)) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x >= 100 || i === 0 ? Math.round(x) : x.toFixed(1)} ${u[i]}`;
}

const clip = (s: string, n = 120) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Oracle: EXPLAIN PLAN FOR <sql> → parse plan_table into a cost tree. */
async function oraExplain(c: LiveConnection, sql: string): Promise<ExplainResult> {
  const stmt = sql.replace(/;\s*$/, "").trim();
  const sid = `DF${Date.now().toString().slice(-12)}`;
  const conn = await getOraConn(c);
  try {
    try {
      await conn.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${sid}' FOR ${stmt}`);
    } catch (e) {
      const err = e as { errorNum?: number };
      return {
        engine: "oracle", plan: null, totalCost: 0,
        error: {
          ...splitHelpUrl(withNetworkHint(errMsg(e), c.host)),
          code: err.errorNum ? `ORA-${String(err.errorNum).padStart(5, "0")}` : "SQL-ERROR",
          line: oraErrorLine(e, stmt),
        },
      };
    }
    const rows = await oraRows(
      conn,
      `SELECT id, parent_id, operation, options, object_name,
              cost, cardinality, bytes, access_predicates, filter_predicates
         FROM plan_table WHERE statement_id = :sid ORDER BY id`,
      { sid }
    );
    try {
      await conn.execute(`DELETE FROM plan_table WHERE statement_id = :sid`, { sid });
      await conn.commit();
    } catch { /* cleanup is best-effort — plan_table is a scratch GTT */ }

    if (!rows.length) return { engine: "oracle", plan: null, totalCost: 0, note: "Oracle returned no plan rows for this statement." };

    type Tmp = ExplainNode & { _parent: number | null };
    const map = new Map<number, Tmp>();
    for (const r of rows) {
      const id = Number(r.ID);
      const op = [String(r.OPERATION ?? "").trim(), String(r.OPTIONS ?? "").trim()].filter(Boolean).join(" ");
      const pred = [r.ACCESS_PREDICATES, r.FILTER_PREDICATES].map((p) => (p ? String(p) : "")).filter(Boolean).join(" · ");
      map.set(id, {
        _parent: r.PARENT_ID === null || r.PARENT_ID === undefined ? null : Number(r.PARENT_ID),
        op: op || "SELECT STATEMENT",
        object: r.OBJECT_NAME ? String(r.OBJECT_NAME) : undefined,
        cost: Number(r.COST) || 0,
        rows: Number(r.CARDINALITY) || 0,
        bytes: fmtBytes(r.BYTES),
        note: pred ? clip(pred) : undefined,
        children: [],
      });
    }
    let root: Tmp | null = null;
    for (const node of map.values()) {
      const parent = node._parent !== null ? map.get(node._parent) : undefined;
      if (parent) parent.children!.push(node);
      else if (!root) root = node;
    }
    const clean = (n: Tmp): ExplainNode => ({
      op: n.op, object: n.object, cost: n.cost, rows: n.rows, bytes: n.bytes, note: n.note,
      children: n.children && n.children.length ? (n.children as Tmp[]).map(clean) : undefined,
    });
    const plan = root ? clean(root) : null;
    return { engine: "oracle", plan, totalCost: plan?.cost ?? 0 };
  } finally {
    await conn.close();
  }
}

const myNum = (v: unknown) => { const n = Number(v); return isFinite(n) ? n : 0; };

const MY_ACCESS: Record<string, string> = {
  ALL: "FULL TABLE SCAN",
  index: "FULL INDEX SCAN",
  range: "INDEX RANGE SCAN",
  ref: "INDEX LOOKUP (ref)",
  eq_ref: "UNIQUE INDEX LOOKUP",
  ref_or_null: "INDEX LOOKUP (ref/null)",
  const: "CONST ROW",
  system: "SYSTEM (single row)",
  fulltext: "FULLTEXT SEARCH",
  index_merge: "INDEX MERGE",
  unique_subquery: "UNIQUE SUBQUERY",
  index_subquery: "INDEX SUBQUERY",
};
const MY_WRAP: Record<string, string> = {
  ordering_operation: "ORDER BY",
  grouping_operation: "GROUP BY",
  duplicates_removal: "DISTINCT",
  buffer_result: "BUFFER RESULT",
  windowing: "WINDOW",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
/* ---------------- CSV/JSON import ---------------- */

export interface ImportResult {
  ok: boolean;
  created: boolean;
  inserted: number;
  table: string;
  error?: string;
}

interface ImportBody {
  table: string;
  createNew: boolean;
  columns: string[];              // target column names, order matches each row's values
  types?: string[];               // required when createNew: DDL type per column (validated below)
  rows: (string | number | null)[][];
}

const IMPORT_MAX_ROWS = 50000;

/** Keep only identifier-safe characters; Oracle folds unquoted names to upper case. */
const identOra = (s: string) => s.toUpperCase().replace(/[^A-Z0-9_$#]/g, "").slice(0, 128);

/** Whitelist the client-supplied column type so it can never smuggle DDL. */
function safeOraType(t: string): string {
  return /^(NUMBER(\(\d+(,\d+)?\))?|VARCHAR2\(\d+\)|CHAR\(\d+\)|CLOB|DATE|TIMESTAMP)$/i.test(t.trim()) ? t.trim().toUpperCase() : "VARCHAR2(4000)";
}
/**
 * Validate an import payload, naming what is wrong. The shape is easy to get subtly
 * wrong from a script — `columns: [{name, type}]` instead of `columns: string[]` +
 * `types: string[]` used to reach Oracle as ten identical `OBJECTOBJECT` identifiers
 * and come back as `ORA-00957: duplicate column name`, which tells the caller nothing.
 * Every rejection here is a 400 that says what was expected.
 */
function readImportBody(body: unknown): { body: ImportBody } | { error: string } {
  const b = body as Partial<ImportBody> | undefined;
  if (!b || typeof b !== "object") return { error: "Invalid import payload — expected a JSON object." };
  if (typeof b.table !== "string" || !b.table.trim()) return { error: "Invalid import payload — `table` must be a non-empty string." };
  if (!Array.isArray(b.columns) || !b.columns.length) return { error: "Invalid import payload — `columns` must be a non-empty array of column names." };

  const bad = b.columns.findIndex((c) => typeof c !== "string" || !c.trim());
  if (bad >= 0) {
    const got = b.columns[bad];
    return {
      error: `Invalid import payload — \`columns[${bad}]\` is ${typeof got === "object" ? "an object" : `a ${typeof got}`}, expected a column name. `
        + "Send `columns: string[]` with a parallel `types: string[]` (only needed when `createNew` is true), not objects.",
    };
  }
  const columns = (b.columns as string[]).map((c) => c.trim());
  const seen = new Map<string, number>();
  for (let i = 0; i < columns.length; i++) {
    const key = columns[i].toUpperCase();
    const first = seen.get(key);
    if (first !== undefined) return { error: `Invalid import payload — \`columns[${i}]\` ("${columns[i]}") repeats \`columns[${first}]\`; column names must be unique.` };
    seen.set(key, i);
  }

  if (!Array.isArray(b.rows)) return { error: "Invalid import payload — `rows` must be an array of value arrays." };
  const notArray = b.rows.findIndex((r) => !Array.isArray(r));
  if (notArray >= 0) return { error: `Invalid import payload — \`rows[${notArray}]\` is not an array; each row is an array of values in \`columns\` order.` };
  const wrongLen = (b.rows as unknown[][]).findIndex((r) => r.length !== columns.length);
  if (wrongLen >= 0) {
    return { error: `Invalid import payload — \`rows[${wrongLen}]\` has ${(b.rows as unknown[][])[wrongLen].length} value(s) but there are ${columns.length} column(s).` };
  }

  const types = Array.isArray(b.types) ? b.types.map(String) : undefined;
  // types only matter for CREATE TABLE; a mismatched list there would silently
  // shift every column's type by one, so it is a rejection, not a fallback
  if (b.createNew && (!types || types.length !== columns.length)) {
    return { error: `Invalid import payload — \`createNew\` needs \`types\` with one entry per column (${columns.length} expected${types ? `, got ${types.length}` : ""}).` };
  }

  return { body: { table: b.table, createNew: !!b.createNew, columns, types, rows: b.rows as (string | number | null)[][] } };
}

async function oraImport(c: LiveConnection, body: ImportBody): Promise<ImportResult> {
  const table = identOra(body.table);
  const cols = body.columns.map(identOra);
  const conn = await getOraConn(c);
  try {
    let created = false;
    if (body.createNew) {
      const defs = cols.map((col, i) => `"${col}" ${safeOraType(body.types?.[i] ?? "VARCHAR2(4000)")}`).join(", ");
      await conn.execute(`CREATE TABLE "${table}" (${defs})`, [], { autoCommit: true });
      created = true;
    }
    const colList = cols.map((col) => `"${col}"`).join(", ");
    const binds = cols.map((_, i) => `:${i + 1}`).join(", ");
    const sql = `INSERT INTO "${table}" (${colList}) VALUES (${binds})`;
    // bind everything as strings (CSV is text anyway) with per-column maxSize so executeMany
    // has stable bind types even when the first row of a column is null
    const data = body.rows.map((r) => cols.map((_, ci) => { const v = r[ci]; return v == null || v === "" ? null : String(v); }));
    const bindDefs = cols.map((_, ci) => {
      let max = 1;
      for (const r of data) { const v = r[ci]; if (v != null && v.length > max) max = v.length; }
      return { type: oracledb.STRING, maxSize: Math.min(4000, max) };
    });
    const res = await conn.executeMany(sql, data, { autoCommit: true, bindDefs });
    return { ok: true, created, inserted: res.rowsAffected ?? data.length, table };
  } finally {
    await conn.close();
  }
}

/* ---------------- Row editor: insert / update / delete single rows (Oracle) ---------------- */

interface RowEditColumn {
  name: string;
  /** display type, e.g. VARCHAR2(50) */
  dataType: string;
  baseType: string;
  nullable: boolean;
  pk: boolean;
  /** false = the grid shows the value but refuses to write it back; `reason` says why */
  editable: boolean;
  reason?: string;
  /** characters the column accepts, for the input's maxLength (character types only) */
  maxLength?: number;
}

interface TableRowsResult {
  table: string;
  columns: RowEditColumn[];
  rows: (string | number | null)[][];
  /** parallel to `rows` — the ROWID each one is written back through */
  rowIds: string[];
  truncated: boolean;
  /** false when no row here can be written at all (a view, or every column unsupported) */
  writable: boolean;
  reason?: string;
}

type RowAction = "insert" | "update" | "delete";

interface RowChangeBody {
  table: string;
  action: RowAction;
  /** update/delete: which row. Ignored for insert. */
  rowId?: string;
  /** insert/update: column name → new value. Only the columns being written. */
  values?: Record<string, string | number | null>;
  /** update/delete: the row as the grid last read it, so a reused ROWID matches nothing. */
  original?: Record<string, string | number | null>;
}

interface RowChangeResult {
  ok: boolean;
  action: RowAction;
  table: string;
  /** the statement that ran, binds left as placeholders — there to be shown, not re-parsed */
  sql: string;
  /** ROWID of the inserted/updated row (null after a delete) */
  rowId: string | null;
  /** the row re-read from the database, so defaults and triggers are visible immediately */
  row: (string | number | null)[] | null;
}

/**
 * Types a single-line text box can round-trip without losing anything. Everything else is
 * shown read-only on purpose: `mapVal` renders LOBs as `[BLOB]`, RAW as a truncated hex
 * prefix and VECTOR as JSON, so writing the *rendered* text back would quietly replace the
 * value with its own preview. Time-zone timestamps are excluded for the same reason — the
 * grid shows them normalised to UTC, and saving that back would move the stored offset.
 */
function rowEditReason(baseType: string, virtual: boolean, identity: string | null): string | null {
  if (virtual) return "virtual column — Oracle computes it from the other columns.";
  if (identity === "ALWAYS") return "identity column generated always — Oracle assigns the value.";
  const t = baseType.toUpperCase();
  if (/^(VARCHAR2|NVARCHAR2|CHAR|NCHAR|NUMBER|FLOAT|BINARY_FLOAT|BINARY_DOUBLE|DATE)$/.test(t)) return null;
  if (/^TIMESTAMP\(\d+\)$/.test(t)) return null;
  if (/TIME ZONE/.test(t)) return `${t} carries a time zone that the grid renders in UTC — editing it here would move the stored value.`;
  if (/^(CLOB|NCLOB|BLOB|BFILE|LONG|LONG RAW)$/.test(t)) return `${t} is shown as a placeholder rather than its contents.`;
  if (t === "RAW") return "RAW is shown as a truncated hex preview, not the full bytes.";
  return `${t} values cannot be edited from the data grid.`;
}

/** Normalise a typed-in date to the one format the TO_DATE/TO_TIMESTAMP calls below use. */
function normalizeStamp(raw: string | number): { value: string } | { error: string } {
  const m = String(raw).trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?Z?$/);
  if (!m) return { error: `expected a date as YYYY-MM-DD or YYYY-MM-DD HH24:MI:SS, got "${String(raw).slice(0, 40)}"` };
  return { value: `${m[1]} ${m[2] ?? "00"}:${m[3] ?? "00"}:${m[4] ?? "00"}` };
}

/**
 * How one column's value reaches Oracle. Every value is a bind — the only text this builds
 * from the request is the placeholder name, so a value can never become SQL.
 */
function rowValueBind(
  baseType: string,
  raw: string | number | null
): { sql: (ph: string) => string; value: string | number | null } | { error: string } {
  const t = baseType.toUpperCase();
  // Oracle stores '' as NULL anyway, so an emptied box means NULL — there is no third state.
  if (raw === null || (typeof raw === "string" && raw.trim() === "")) return { sql: (ph) => ph, value: null };
  if (/^(NUMBER|FLOAT|BINARY_FLOAT|BINARY_DOUBLE)$/.test(t)) {
    const text = String(raw).trim();
    if (!Number.isFinite(typeof raw === "number" ? raw : Number(text))) {
      return { error: `"${String(raw).slice(0, 40)}" is not a valid ${t}` };
    }
    // Number() is only the validity check. Binding the parsed double would round a NUMBER(38)
    // past the ~15 significant digits a double holds — 12345678901234567890 would commit
    // silently as 12345678901234567000 — so the digits reach Oracle as text, as the
    // importer's do, and Oracle converts them at full precision.
    return { sql: (ph) => ph, value: text };
  }
  if (t === "DATE" || /^TIMESTAMP\(\d+\)$/.test(t)) {
    const s = normalizeStamp(raw);
    if ("error" in s) return { error: s.error };
    const fn = t === "DATE" ? "TO_DATE" : "TO_TIMESTAMP";
    return { sql: (ph) => `${fn}(${ph}, 'YYYY-MM-DD HH24:MI:SS')`, value: s.value };
  }
  return { sql: (ph) => ph, value: String(raw) };
}

/** Double-quote an identifier that came from the data dictionary, not from the request. */
const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

/**
 * Extra WHERE predicates pinning a change to the row the grid actually read. A ROWID on its
 * own is not an identity: Oracle hands a deleted row's ROWID to the next insert that lands in
 * that block, so a stale grid could delete or overwrite a row it never showed. Comparing the
 * values it displayed makes that case match nothing, which surfaces as the "row is gone"
 * message instead — and catches a concurrent edit of the same row on the way.
 *
 * Only editable columns take part; `mapVal` renders the rest as placeholders that would never
 * compare equal. Dates go through the same mask `mapVal` prints them with, so a fractional
 * second the grid never showed cannot make an untouched row look changed, and NUMBER is
 * compared in double space, where node-oracledb has already put the value the grid holds.
 */
function rowMatchWhere(
  columns: RowEditColumn[],
  original: Record<string, string | number | null> | undefined
): { sql: string; binds: Record<string, unknown> } {
  const byName = new Map(columns.map((col) => [col.name.toUpperCase(), col]));
  const parts: string[] = [];
  const binds: Record<string, unknown> = {};
  let i = 0;
  for (const [rawName, was] of Object.entries(original ?? {})) {
    const col = byName.get(rawName.trim().toUpperCase());
    if (!col?.editable) continue;
    const ident = quoteIdent(col.name);
    // Oracle stores '' as NULL, so both spellings of "empty" mean the same predicate
    if (was === null || (typeof was === "string" && was === "")) {
      parts.push(`${ident} IS NULL`);
      continue;
    }
    const key = `w${i++}`;
    binds[key] = String(was);
    const t = col.baseType.toUpperCase();
    if (t === "DATE" || /^TIMESTAMP\(\d+\)$/.test(t)) parts.push(`TO_CHAR(${ident}, 'YYYY-MM-DD HH24:MI:SS') = :${key}`);
    else if (/^(NUMBER|FLOAT)$/.test(t)) parts.push(`TO_BINARY_DOUBLE(${ident}) = TO_BINARY_DOUBLE(:${key})`);
    else parts.push(`${ident} = :${key}`);
  }
  return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", binds };
}

/**
 * Resolve a name to the exact dictionary spelling of a **table** in this schema. Views are
 * deliberately not resolved: a view's ROWID is the base table's only in the simplest
 * key-preserving cases, so writing rows back through one is not dependable.
 */
async function oraResolveTable(conn: oracledb.Connection, name: string): Promise<string | null> {
  const rows = await oraRows(conn, `SELECT table_name FROM user_tables WHERE table_name = :n OR table_name = UPPER(:n)`, { n: name });
  // exact spelling wins, so a real lowercase "orders" is never answered with "ORDERS"
  const exact = rows.find((r) => String(r.TABLE_NAME) === name);
  return exact ? String(exact.TABLE_NAME) : rows.length ? String(rows[0].TABLE_NAME) : null;
}

/** The columns `SELECT *` returns, in that order, each marked editable or not. */
async function oraRowColumns(conn: oracledb.Connection, table: string): Promise<RowEditColumn[]> {
  // user_tab_cols (not user_tab_columns) is what carries VIRTUAL_COLUMN and HIDDEN_COLUMN;
  // hidden columns are excluded because SELECT * does not return them either.
  const cols = await oraRows(
    conn,
    `SELECT column_name, data_type, data_length, char_length, data_precision, data_scale, nullable, virtual_column
       FROM user_tab_cols WHERE table_name = :n AND hidden_column = 'NO' ORDER BY column_id`,
    { n: table }
  );
  // separate query: user_tab_identity_cols is empty on a table with no identity column, and
  // oraRows turns any failure into [] — a join would take the whole column list down with it
  const idents = await oraRows(conn, `SELECT column_name, generation_type FROM user_tab_identity_cols WHERE table_name = :n`, { n: table });
  const identMap = new Map(idents.map((r) => [String(r.COLUMN_NAME), String(r.GENERATION_TYPE ?? "").toUpperCase()]));
  const pkRows = await oraRows(
    conn,
    `SELECT cc.column_name
       FROM user_constraints uc JOIN user_cons_columns cc ON cc.constraint_name = uc.constraint_name
      WHERE uc.table_name = :n AND uc.constraint_type = 'P'`,
    { n: table }
  );
  const pkSet = new Set(pkRows.map((r) => String(r.COLUMN_NAME)));

  return cols.map((r) => {
    const name = String(r.COLUMN_NAME);
    const baseType = String(r.DATA_TYPE);
    const charLen = r.CHAR_LENGTH == null ? null : Number(r.CHAR_LENGTH) || null;
    const precision = r.DATA_PRECISION == null ? null : Number(r.DATA_PRECISION);
    const scale = r.DATA_SCALE == null ? null : Number(r.DATA_SCALE);
    const reason = rowEditReason(baseType, String(r.VIRTUAL_COLUMN) === "YES", identMap.get(name) ?? null);
    return {
      name,
      baseType,
      dataType: composeOraType(baseType, charLen, precision, scale),
      nullable: String(r.NULLABLE) === "Y",
      pk: pkSet.has(name),
      editable: reason === null,
      ...(reason ? { reason } : {}),
      ...(charLen && /^(VARCHAR2|NVARCHAR2|CHAR|NCHAR)$/.test(baseType.toUpperCase()) ? { maxLength: charLen } : {}),
    };
  });
}

/** Read a page of rows together with the ROWID that identifies each one. */
async function oraTableRows(c: LiveConnection, name: string, limit: number, session?: oracledb.Connection): Promise<TableRowsResult> {
  const lim = Math.min(MAX_ROWS, Math.max(1, limit));
  const conn = session ?? await getOraConn(c);
  try {
    const table = await oraResolveTable(conn, name);
    if (!table) {
      return {
        table: name, columns: [], rows: [], rowIds: [], truncated: false, writable: false,
        reason: `${name} is not a table in this schema. Rows are edited through a table's ROWID, which a view does not dependably have.`,
      };
    }
    const columns = await oraRowColumns(conn, table);
    if (!columns.length) {
      return { table, columns: [], rows: [], rowIds: [], truncated: false, writable: false, reason: `Could not read the columns of ${table}.` };
    }
    const list = columns.map((col) => `t.${quoteIdent(col.name)}`).join(", ");
    // lim is clamped above, so inlining it is safe — FETCH FIRST will not take a bind here
    const r = await conn.execute<unknown[]>(
      `SELECT t.ROWID, ${list} FROM ${quoteIdent(table)} t FETCH FIRST ${lim + 1} ROWS ONLY`,
      [],
      { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );
    const all = (r.rows ?? []) as unknown[][];
    const page = all.slice(0, lim);
    const editable = columns.filter((col) => col.editable).length;
    return {
      table,
      columns,
      rows: page.map((row) => row.slice(1).map(mapVal)),
      rowIds: page.map((row) => String(row[0])),
      truncated: all.length > lim,
      writable: editable > 0,
      ...(editable ? {} : { reason: `No column of ${table} holds a type the data grid can write back.` }),
    };
  } finally {
    if (!session) await conn.close();
  }
}

/** Apply one row change. Identifiers come from the dictionary, values are always binds. */
async function oraRowChange(c: LiveConnection, body: RowChangeBody, session?: oracledb.Connection): Promise<RowChangeResult | { error: string }> {
  const conn = session ?? await getOraConn(c);
  try {
    const table = await oraResolveTable(conn, body.table);
    if (!table) return { error: `${body.table} is not a table in this schema — rows can only be edited on tables.` };
    const columns = await oraRowColumns(conn, table);
    const byName = new Map(columns.map((col) => [col.name.toUpperCase(), col]));
    const gone = "That row is not there any more — it was deleted, moved or changed by someone else since this grid was loaded. Refresh to see the current rows.";
    const match = rowMatchWhere(columns, body.original);

    if (body.action === "delete") {
      if (!body.rowId) return { error: "The row to delete could not be identified. Refresh the grid and try again." };
      const sql = `DELETE FROM ${quoteIdent(table)} WHERE ROWID = :rid${match.sql}`;
      const r = await conn.execute(sql, { ...match.binds, rid: body.rowId }, { autoCommit: !session });
      if (!r.rowsAffected) return { error: gone };
      return { ok: true, action: "delete", table, sql, rowId: null, row: null };
    }

    const entries = Object.entries(body.values ?? {});
    if (!entries.length) {
      return { error: body.action === "update" ? "Nothing changed — no column was given a new value." : "A new row needs at least one column value." };
    }
    const assignments: string[] = [];
    const insertCols: string[] = [];
    const insertVals: string[] = [];
    const binds: Record<string, unknown> = {};
    for (const [i, [rawName, rawValue]] of entries.entries()) {
      const col = byName.get(rawName.trim().toUpperCase());
      if (!col) return { error: `${table} has no column named ${rawName}.` };
      if (!col.editable) return { error: `${col.name} cannot be edited here — ${col.reason}` };
      const bound = rowValueBind(col.baseType, rawValue);
      if ("error" in bound) return { error: `${col.name}: ${bound.error}.` };
      const key = `v${i}`;
      binds[key] = bound.value;
      assignments.push(`${quoteIdent(col.name)} = ${bound.sql(`:${key}`)}`);
      insertCols.push(quoteIdent(col.name));
      insertVals.push(bound.sql(`:${key}`));
    }

    let sql: string;
    let rowId: string;
    if (body.action === "update") {
      if (!body.rowId) return { error: "The row to update could not be identified. Refresh the grid and try again." };
      // RETURNING, not body.rowId: an update that moves the row — a partition key on a table
      // with ENABLE ROW MOVEMENT — leaves it at a new ROWID, and re-reading the old one would
      // find nothing and hand the grid back its stale values under a "saved" toast.
      sql = `UPDATE ${quoteIdent(table)} SET ${assignments.join(", ")} WHERE ROWID = :rid${match.sql} RETURNING ROWID INTO :df_rowid`;
      const r = await conn.execute(
        sql,
        { ...binds, ...match.binds, rid: body.rowId, df_rowid: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 64 } },
        { autoCommit: !session }
      );
      if (!r.rowsAffected) return { error: gone };
      rowId = String((r.outBinds as { df_rowid: string[] }).df_rowid[0]);
    } else {
      // RETURNING hands back the new ROWID, so the grid can keep editing the row it just made
      sql = `INSERT INTO ${quoteIdent(table)} (${insertCols.join(", ")}) VALUES (${insertVals.join(", ")}) RETURNING ROWID INTO :df_rowid`;
      const r = await conn.execute(
        sql,
        { ...binds, df_rowid: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 64 } },
        { autoCommit: !session }
      );
      rowId = String((r.outBinds as { df_rowid: string[] }).df_rowid[0]);
    }

    // re-read: defaults, identity values and row triggers only show up after the write
    const list = columns.map((col) => `t.${quoteIdent(col.name)}`).join(", ");
    const back = await conn.execute<unknown[]>(
      `SELECT ${list} FROM ${quoteIdent(table)} t WHERE t.ROWID = :rid`,
      { rid: rowId },
      { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );
    const row = back.rows?.[0] ? back.rows[0].map(mapVal) : null;
    return { ok: true, action: body.action, table, sql, rowId, row };
  } finally {
    if (!session) await conn.close();
  }
}

/* ---------------- ER diagram (live FKs) ---------------- */

export interface ErdColumn { name: string; type: string; pk: boolean; fk: boolean; nullable: boolean; }
export interface ErdTable { name: string; rowCount: number | null; columns: ErdColumn[]; }
export interface ErdRelationship { name: string; fromTable: string; fromColumns: string[]; toTable: string; toColumns: string[]; }
export interface ErdResult {
  engine: "oracle";
  schema: string;
  tables: ErdTable[];
  relationships: ErdRelationship[];
  truncated: boolean;
  /** Oracle: index/mview internals left out of the model (see ORA_SYSGEN_TABLE). Reported, not silent. */
  hiddenSystem: number;
}

/** Cap entities so the diagram stays legible; huge schemas mark truncated. */
const ERD_MAX_TABLES = 60;

/**
 * Named binds for an `IN` list of table names — `{ clause: ":t0, :t1, …" }`.
 * Only ever called with the ≤60 tables the diagram keeps, so it stays far below
 * Oracle's 1000-expression limit. `NULL` for an empty list keeps the SQL valid
 * (and matches nothing) instead of producing `IN ()`.
 */
function oraNameList(names: string[], prefix = "t"): { clause: string; binds: Record<string, string> } {
  const binds: Record<string, string> = {};
  const parts = names.map((n, i) => {
    binds[`${prefix}${i}`] = n;
    return `:${prefix}${i}`;
  });
  return { clause: parts.length ? parts.join(", ") : "NULL", binds };
}

async function oraErd(c: LiveConnection): Promise<ErdResult> {
  const conn = await getOraConn(c);
  try {
    const hiddenCount = `SELECT COUNT(*) AS n FROM user_tables WHERE ${ORA_SYSGEN_TABLE}`;
    const tabRows = await oraRows(
      conn,
      // One row past the cap: its presence is how we detect truncation without dragging
      // every table of a 2000-table schema across the wire. Three details earn their keep
      // on a dictionary schema, where each touch of `user_mviews` costs ~250 ms:
      //  - the count of what we hid rides along as a scalar subquery (Oracle evaluates it
      //    once and caches it), so honesty about the omission costs no extra round trip;
      //  - NO_UNNEST keeps the optimizer from merging the anti-join into the main query,
      //    which otherwise defeats the ORDER BY + FETCH FIRST top-N plan (1,050 ms → 515);
      //  - the cheap LIKE patterns are tested first, so most rows never reach the anti-join.
      `SELECT t.table_name, t.num_rows,
              (SELECT COUNT(*) FROM user_tables x WHERE ${oraSysgenLike("x.table_name")})
                + (SELECT COUNT(*) FROM user_mviews) AS hidden
       FROM user_tables t
       WHERE NOT (t.table_name LIKE 'BIN$%' OR ${oraSysgenLike("t.table_name")})
         AND NOT EXISTS (SELECT /*+ NO_UNNEST */ 1 FROM user_mviews m WHERE m.mview_name = t.table_name)
       ORDER BY t.table_name FETCH FIRST ${ERD_MAX_TABLES + 1} ROWS ONLY`
    );
    // no rows means the scalar subquery came back with them — count separately rather
    // than claim nothing was hidden (a schema of nothing but DR$ tables would lie)
    const hiddenSystem = tabRows.length
      ? Number(tabRows[0].HIDDEN)
      : Number((await oraRows(conn, hiddenCount))[0]?.N ?? 0);
    const truncated = tabRows.length > ERD_MAX_TABLES;
    const kept = tabRows.slice(0, ERD_MAX_TABLES);
    const keep = new Set(kept.map((r) => String(r.TABLE_NAME)));
    if (!kept.length) {
      return { engine: "oracle", schema: c.user.toUpperCase(), tables: [], relationships: [], truncated, hiddenSystem };
    }
    // every follow-up query filters to the kept tables in SQL. Doing it in JS
    // meant reading the whole dictionary — on SYS that is ~133k column rows to
    // draw 60 boxes.
    const { clause: tabs, binds } = oraNameList([...keep]);

    const colRows = await oraRows(
      conn,
      `SELECT table_name, column_name, data_type, data_length, char_length, data_precision, data_scale, nullable, column_id
       FROM user_tab_columns WHERE table_name IN (${tabs}) ORDER BY table_name, column_id`,
      binds
    );
    const pkRows = await oraRows(
      conn,
      `SELECT uc.table_name, cc.column_name
       FROM user_constraints uc JOIN user_cons_columns cc ON cc.constraint_name = uc.constraint_name
       WHERE uc.constraint_type = 'P' AND uc.table_name IN (${tabs})`,
      binds
    );
    const fkRows = await oraRows(
      conn,
      `SELECT rc.constraint_name AS fk, rc.table_name AS from_tab, cc.column_name AS from_col,
              rk.table_name AS to_tab, rk.column_name AS to_col, cc.position AS pos
       FROM user_constraints rc
       JOIN user_cons_columns cc ON cc.constraint_name = rc.constraint_name
       JOIN user_cons_columns rk ON rk.constraint_name = rc.r_constraint_name AND rk.position = cc.position
       WHERE rc.constraint_type = 'R' AND rc.table_name IN (${tabs})
       ORDER BY rc.constraint_name, cc.position`,
      binds
    );

    const pkSet = new Set(pkRows.map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`));
    // a column is "fk" if it appears as the local side of any FK
    const fkColSet = new Set(fkRows.map((r) => `${r.FROM_TAB}.${r.FROM_COL}`));

    const colsByTable = new Map<string, ErdColumn[]>();
    for (const r of colRows) {
      const t = String(r.TABLE_NAME);
      const key = `${t}.${r.COLUMN_NAME}`;
      // DATA_LENGTH is bytes: an NVARCHAR2(2000) reports 4000, which is not a declarable length.
      // National types are always declared in characters, so take CHAR_LENGTH for those.
      const isNational = /^N(VAR)?CHAR2?$/.test(String(r.DATA_TYPE));
      const length = isNational && Number(r.CHAR_LENGTH) > 0 ? Number(r.CHAR_LENGTH) : r.DATA_LENGTH == null ? null : Number(r.DATA_LENGTH);
      const precision = r.DATA_PRECISION == null ? null : Number(r.DATA_PRECISION);
      const scale = r.DATA_SCALE == null ? null : Number(r.DATA_SCALE);
      const baseType = String(r.DATA_TYPE);
      const charLen = ["VARCHAR2", "CHAR", "NVARCHAR2", "NCHAR", "RAW"].includes(baseType) ? length : null;
      (colsByTable.get(t) ?? colsByTable.set(t, []).get(t)!).push({
        name: String(r.COLUMN_NAME),
        type: composeOraType(baseType, charLen, precision, scale),
        pk: pkSet.has(key),
        fk: fkColSet.has(key),
        nullable: String(r.NULLABLE) === "Y",
      });
    }

    const tables: ErdTable[] = kept.map((r) => ({
      name: String(r.TABLE_NAME),
      rowCount: r.NUM_ROWS == null ? null : Number(r.NUM_ROWS),
      columns: colsByTable.get(String(r.TABLE_NAME)) ?? [],
    }));

    // group FK column pairs per constraint; only keep edges whose both ends are visible
    const relMap = new Map<string, ErdRelationship>();
    for (const r of fkRows) {
      const from = String(r.FROM_TAB);
      const to = String(r.TO_TAB);
      if (!keep.has(from) || !keep.has(to)) continue;
      const name = String(r.FK);
      const rel = relMap.get(name) ?? { name, fromTable: from, toTable: to, fromColumns: [], toColumns: [] };
      rel.fromColumns.push(String(r.FROM_COL));
      rel.toColumns.push(String(r.TO_COL));
      relMap.set(name, rel);
    }

    return { engine: "oracle", schema: c.user.toUpperCase(), tables, relationships: [...relMap.values()], truncated, hiddenSystem };
  } finally {
    await conn.close();
  }
}

/* ---------------- Copy objects into another connection (Oracle) ---------------- */

/**
 * A copy is capped rather than streamed. Everything below runs inside one HTTP request, so
 * the caps are what stop a schema nobody looked at first from holding a request open for an
 * hour. Both are reported in the plan, so the UI can say "this is more than one run" before
 * anything is created rather than after.
 */
const OBJECT_COPY_MAX_OBJECTS = 2000;
const OBJECT_COPY_BUDGET_MS = 300_000;
const OBJECT_COPY_DDL_LOCK_S = 10;

/** What a copy does with an object the target already has. */
type CopyExisting = "skip" | "replace";

interface ObjectCopyItem {
  name: string;
  existsInTarget: boolean;
  /**
   * The object this one is built on, when the target does not have it — an index whose table
   * has not been copied yet, a trigger whose table or view has not. Absent for everything that
   * can be created as things stand, which is every object of a kind that stands on its own.
   */
  missingBase?: string;
}

interface ObjectCopyKindSummary {
  kind: CopyKind;
  label: string;
  note: string;
  /** what replacing an existing one costs — dropping a table is not dropping an index */
  replaceNote: string;
  /** objects of this kind live in a tablespace, so the choice about it is worth offering */
  hasTablespace: boolean;
  /** replacing one is its own create statement, so "drop and recreate" is the wrong name for it */
  replaceInPlace: boolean;
  /** objects of this kind run by themselves once created (jobs) — the UI offers whether to enable them */
  activates: boolean;
  /**
   * What objects of this kind are built on — "tables", "tables and views" — so the browser can
   * say which run to do first about a blocked object instead of always saying "tables". Empty
   * for a kind that stands on its own.
   */
  baseLabel: string;
  /** this is the kind the run will copy — the plan surveys every kind, chosen or not */
  selected: boolean;
  total: number;
  conflicts: number;
}

interface ObjectCopyPlan {
  sourceId: string;
  sourceName: string;
  sourceSchema: string;
  targetId: string;
  targetName: string;
  targetSchema: string;
  kind: CopyKind;
  label: string;
  breakdown: ObjectCopyKindSummary[];
  /** the objects of the chosen kind, in name order — what the run will walk */
  items: ObjectCopyItem[];
  total: number;
  conflicts: number;
  /** how many of them name a table the target has not got — they would be skipped, not created */
  blocked: number;
  cap: number;
  overCap: boolean;
  targetReadOnly: boolean;
  targetSystemSchema: boolean;
  /** the two connections resolve to the same schema on the same database — nothing to copy */
  sameSchema: boolean;
  checkedAt: string;
}

interface ObjectCopyObjectResult {
  name: string;
  status: "created" | "replaced" | "skipped" | "failed";
  /** skipped: why. failed: the Oracle error. */
  reason?: string;
  error?: string;
  /**
   * Created, and still not working: a view the target cannot compile because something it
   * selects from is not there, a trigger whose body calls a package that is not, a synonym
   * for a table nobody copied. The object exists, so this is not a failure — but reporting it
   * as a plain "created" would be a green result for a view that raises ORA-04063 on the next
   * select, a trigger that raises it on the next insert, or a synonym that answers ORA-00980
   * to whatever names it next.
   */
  warning?: string;
  /** how many statements it took */
  statements: number;
  /** failed: the statement Oracle rejected */
  sql?: string;
  /** invalid after creation: the target's own compilation errors (user_errors), one per line */
  compileErrors?: string[];
  /** failed on an Oracle internal error (ORA-00600 / ORA-07445): what it means and what to check */
  internalError?: { code: string; argument?: string; where: "source" | "target"; advice: string };
  /** invalid in the source too: the problem was already there before the copy, so it is not a new one */
  originInvalid?: boolean;
  /** the source's own compilation errors (user_errors) for an object that is invalid there */
  originErrors?: string[];
  /** time spent on this object */
  ms?: number;
}

/** One foreign key of a copied table, added after every table in the run exists. */
interface ObjectCopyFkResult {
  table: string;
  name: string;
  status: "created" | "skipped" | "failed";
  reason?: string;
  error?: string;
}

interface ObjectCopyResult {
  sourceName: string;
  sourceSchema: string;
  targetName: string;
  targetSchema: string;
  kind: CopyKind;
  label: string;
  existing: CopyExisting;
  objects: ObjectCopyObjectResult[];
  foreignKeys: ObjectCopyFkResult[];
  created: number;
  replaced: number;
  skipped: number;
  failed: number;
  /** created, but the target cannot compile them yet — always 0 for a kind that is not compiled */
  invalid: number;
  /** how many of the created ones are invalid in the source as well — listed apart from `invalid` */
  invalidInOrigin: number;
  fksCreated: number;
  fksFailed: number;
  /** set when the run gave up at the first error that every later object would hit too */
  stopped?: { error: string; object: string; advice: string; fix?: string };
  timedOut: boolean;
  elapsedMs: number;
  note?: string;
}

/**
 * What each kind lists in the *source* dictionary.
 *
 * The listing excludes the objects Oracle generated for something else, because a copy that
 * recreates them is a copy that fails: recycle-bin (`BIN$`) entries are dropped tables rather
 * than tables, and `ORA_NOISE_TABLE` is the same exclusion the Explorer applies, so the copy
 * offers exactly the tables the rest of the app calls the user's.
 *
 * A kind is added here, in `OBJECT_COPY_KINDS`, and — if it is built on something else — in
 * `OBJECT_COPY_BASE_SQL`. Nothing else in the server needs to know about it, and the browser
 * only needs the name added to its own copy of the union.
 */
const OBJECT_COPY_LIST_SQL: Record<CopyKind, string> = {
  types: `SELECT object_name AS "name" FROM user_objects WHERE object_type = 'TYPE' AND generated = 'N' AND secondary = 'N' AND object_name NOT LIKE 'BIN$%'
            AND object_name NOT LIKE 'SYS\\_YOID%' ESCAPE '\\' AND object_name NOT LIKE 'SYS\\_PLSQL\\_%' ESCAPE '\\' AND object_name NOT LIKE 'SYSTP%'
            ORDER BY object_name`,
  packages: `SELECT object_name AS "name" FROM user_objects WHERE object_type = 'PACKAGE' AND generated = 'N' AND secondary = 'N' AND object_name NOT LIKE 'BIN$%' ORDER BY object_name`,
  procedures: `SELECT object_name AS "name" FROM user_objects WHERE object_type = 'PROCEDURE' AND generated = 'N' AND secondary = 'N' AND object_name NOT LIKE 'BIN$%' ORDER BY object_name`,
  functions: `SELECT object_name AS "name" FROM user_objects WHERE object_type = 'FUNCTION' AND generated = 'N' AND secondary = 'N' AND object_name NOT LIKE 'BIN$%' ORDER BY object_name`,
  // The sequence behind an identity column is Oracle's, not the user's: it is created with the
  // table, dropped with it, named ISEQ$_<object id>_<column> and refuses to be dropped on its
  // own (ORA-32794). `user_objects.generated` is Oracle's own answer to "did a human name
  // this?", so it is the same test the index listing uses rather than a second guess at it.
  sequences: `SELECT s.sequence_name AS "name" FROM user_sequences s
     WHERE NOT EXISTS (
       SELECT 1 FROM user_objects o
        WHERE o.object_name = s.sequence_name AND o.object_type = 'SEQUENCE' AND o.generated = 'Y')
     ORDER BY s.sequence_name`,
  // A materialized view keeps its rows in a table of the same name, and `user_tables` lists
  // it like any other. Copying that as a table would create a plain table where a
  // materialized view belongs and then leave the materialized-view run to fail on the name
  // (ORA-00955), so the container is left to the kind that owns it.
  tables: `SELECT table_name AS "name" FROM user_tables t WHERE NOT ${ORA_NOISE_TABLE}
     AND NOT EXISTS (SELECT 1 FROM user_mviews m WHERE m.mview_name = t.table_name)
     ORDER BY table_name`,
  // Indexes are mostly an exercise in leaving out the ones that are not anybody's to copy:
  //   · the index behind a primary or unique key is created *by* that constraint, and the
  //     table copy already brings it — recreating it by hand would be a second index over the
  //     same columns at best, and ORA-01408 at worst
  //   · `generated = 'Y'` is Oracle's own answer to "did a human name this?", which catches
  //     the constraint indexes it names itself along with LOB and IOT internals
  //   · an index on someone else's table, or on a cluster, is not this schema's to recreate
  // What is left is the indexes somebody wrote a CREATE INDEX for, which is the whole point.
  indexes: `SELECT index_name AS "name" FROM user_indexes i
     WHERE table_owner = USER AND table_type = 'TABLE'
       AND generated = 'N' AND index_name NOT LIKE 'BIN$%'
       AND index_type NOT IN ('LOB', 'IOT - TOP')
       AND NOT ${ORA_NOISE_TABLE}
       AND NOT EXISTS (
         SELECT 1 FROM user_constraints c
          WHERE c.index_name = i.index_name AND c.constraint_type IN ('P', 'U'))
       AND NOT EXISTS (
         SELECT 1 FROM user_mviews m WHERE m.mview_name = i.table_name)
     ORDER BY index_name`,
  // A view is text, and the copy's whole job is that text arriving in another schema with its
  // meaning intact — which is why `retargetSchema` earns its keep here more than anywhere
  // else: a view body is the likeliest place for someone to have typed WMT_RETAIL.ORDERS by
  // hand, and a copy that leaves it reads the source database for ever.
  //
  // `generated = 'Y'` leaves out the views Oracle built for something of its own, the same
  // test the sequence and index listings use. A materialized view is not in `user_views` at
  // all, so nothing has to be done about one here.
  views: `SELECT v.view_name AS "name" FROM user_views v
     WHERE NOT EXISTS (
       SELECT 1 FROM user_objects o
        WHERE o.object_name = v.view_name AND o.object_type = 'VIEW' AND o.generated = 'Y')
     ORDER BY v.view_name`,
  // The container table, its index and the rows in it all arrive with the CREATE, so a
  // materialized view is listed from `user_mviews` alone and nothing here has to describe the
  // pieces underneath it — the table and index listings leave those out instead.
  mviews: `SELECT mview_name AS "name" FROM user_mviews ORDER BY mview_name`,
  // `user_synonyms` is the private ones, which is exactly the right list: a PUBLIC synonym is
  // owned by PUBLIC rather than by this schema, is visible to every session on the database,
  // and needs a privilege of its own to create — copying one is a change to the database, not
  // to the target schema, so it is not offered and the kind's note says so.
  //
  //   · a synonym whose object has been dropped points at a `BIN$` name, and recreating it in
  //     the target is a name for something that does not exist there under any name
  //   · `generated = 'Y'` leaves out the ones Oracle named for something of its own, the same
  //     test the sequence, index, view and trigger listings use
  //
  // A synonym over a database link is *not* excluded, and that is a decision rather than an
  // oversight. The link is not one of the kinds this copies, so one landing in a target that
  // has no such link is a synonym that does not resolve — but a target that does have the
  // link needs the synonym, and leaving them out would drop objects silently. It lands, and
  // the invalid check afterwards is what says whether it works.
  synonyms: `SELECT s.synonym_name AS "name" FROM user_synonyms s
     WHERE s.table_name NOT LIKE 'BIN$%'
       AND NOT EXISTS (
         SELECT 1 FROM user_objects o
          WHERE o.object_name = s.synonym_name AND o.object_type = 'SYNONYM' AND o.generated = 'Y')
     ORDER BY s.synonym_name`,
  // A trigger is offered only where copying it means something in another schema:
  //   · `base_object_type` leaves out the ones on the SCHEMA and the DATABASE — a DDL or
  //     logon trigger is a rule about the account rather than one of its objects, and
  //     recreating it in the target changes what that account is allowed to do
  //   · a trigger on someone else's table is not this schema's to recreate, the same
  //     exclusion the index listing makes
  //   · `ORA_NOISE_TABLE` takes out the triggers Oracle keeps on its own tables — a
  //     materialized view log, a container table, a Text index table — which are the
  //     dictionary's business and fail or misfire in a target that has no such thing
  //   · `generated = 'Y'` leaves out the ones Oracle named for something of its own
  // DBMS_SCHEDULER jobs this schema's owner created. Two families are Oracle's own and left out:
  // `DBMS_JOB$_n` is how 19c runs a legacy DBMS_JOB job (its number is assigned by the database
  // and recreating it under that name in another one is asking for a clash), and `MV_RF$J_…`
  // is a materialized view's refresh schedule, which arrives with the materialized view.
  jobs: `SELECT job_name AS "name" FROM user_scheduler_jobs
     WHERE job_name NOT LIKE 'DBMS\\_JOB$\\_%' ESCAPE '\\'
       AND job_name NOT LIKE 'MV\\_RF$J\\_%' ESCAPE '\\'
       AND job_subname IS NULL
     ORDER BY job_name`,
  triggers: `SELECT t.trigger_name AS "name" FROM user_triggers t
     WHERE t.base_object_type IN ('TABLE', 'VIEW')
       AND t.table_owner = USER
       AND t.trigger_name NOT LIKE 'BIN$%'
       AND NOT ${ORA_NOISE_TABLE}
       AND NOT EXISTS (
         SELECT 1 FROM user_objects o
          WHERE o.object_name = t.trigger_name AND o.object_type = 'TRIGGER' AND o.generated = 'Y')
     ORDER BY t.trigger_name`,
};

/**
 * What each object of a kind is built on, for the kinds that are built on something at all.
 *
 * Read from the source, because that is where the object exists; what the *target* is missing
 * is then a lookup against what it already has, among the kinds `copyBaseKinds` names. A kind
 * with no entry here has `requiresTable: false` and never asks.
 *
 * The query answers with a name and nothing else — not which kind of object it is. That is
 * deliberate: a trigger's base object can be a table or a view, the target is searched for
 * both, and a name that is there under either is a base object this trigger can be created on.
 * Asking Oracle which one it is in the *source* would only let the run refuse a name the
 * target has.
 */
const OBJECT_COPY_BASE_SQL: Partial<Record<CopyKind, string>> = {
  indexes: `SELECT index_name AS "name", table_name AS "tbl" FROM user_indexes WHERE table_owner = USER`,
  triggers: `SELECT trigger_name AS "name", table_name AS "tbl" FROM user_triggers
     WHERE base_object_type IN ('TABLE', 'VIEW') AND table_owner = USER`,
};

/**
 * Ask this session for DDL that can land in another schema.
 *
 * Which parameters and why is `copyTransforms` in `server/objectCopy.ts`; this is the half
 * that talks to Oracle. Each parameter is set on its own and its failure ignored: the set is
 * version-dependent, and an older database refusing one of them (ORA-31604) must not cost the
 * copy the other parameters.
 */
async function oraCopyPrepareMetadata(conn: oracledb.Connection, preserveTablespace: boolean): Promise<void> {
  for (const [name, value] of copyTransforms(preserveTablespace)) {
    await conn
      .execute(
        `BEGIN dbms_metadata.set_transform_param(dbms_metadata.session_transform, :n, :v); END;`,
        { n: name, v: value }
      )
      .catch(() => {});
  }
}

/** Every object of one kind in the connected schema, as the dictionary spells it. */
async function oraCopyList(conn: oracledb.Connection, kind: CopyKind): Promise<string[]> {
  const rows = await oraExecRows(conn, OBJECT_COPY_LIST_SQL[kind]);
  return rows.map((r) => String(r.name));
}

/** Object name → the object it is built on, empty for a kind that is not built on one. */
async function oraCopyBaseObjects(conn: oracledb.Connection, kind: CopyKind): Promise<Map<string, string>> {
  const sql = OBJECT_COPY_BASE_SQL[kind];
  if (!sql) return new Map();
  const rows = await oraExecRows(conn, sql);
  return new Map(rows.map((r) => [String(r.name), String(r.tbl)]));
}

/** What the target already has, as `KIND NAME` keys, for one query rather than one per kind. */
async function oraCopyExisting(conn: oracledb.Connection, kinds: CopyKind[]): Promise<Set<string>> {
  const have = new Set<string>();
  if (!kinds.length) return have;
  const types = kinds.map((k) => copyKindSpec(k).objectType);
  const rows = await oraExecRows(
    conn,
    `SELECT object_type AS "type", object_name AS "name" FROM user_objects
     WHERE object_type IN (${types.map((t) => `'${t}'`).join(",")}) AND object_name NOT LIKE 'BIN$%'`
  );
  const kindOfType = new Map(kinds.map((k) => [copyKindSpec(k).objectType, k]));
  for (const r of rows) {
    const kind = kindOfType.get(String(r.type));
    if (kind) have.add(`${kind} ${String(r.name)}`);
  }
  return have;
}

/**
 * Which of these objects the target has but cannot compile.
 *
 * A view is created `FORCE`, so one whose tables are not in the target is created INVALID
 * rather than refused — which is the bet that makes the order views are copied in irrelevant,
 * and the reason a run of them cannot be reported from the `CREATE`s alone. A trigger is the
 * same shape of problem from the other direction: its base table has to be there or the
 * `CREATE` is refused, but whatever its body *calls* need not be, and a trigger that cannot
 * compile is a trigger that raises ORA-04063 on the next insert instead of the next select.
 *
 * A disabled trigger is not an invalid one — `status` is about compilation, and the copy
 * brings the source's enabled or disabled state across on purpose — so nothing here reports
 * one, which is right.
 *
 * A synonym is the odd one out, and knowingly so. Nothing about it is compiled: it is a name
 * and a target, and Oracle creates one for an object that is not there rather than refusing
 * it. Asking this question of the synonyms anyway costs one query and turns a dangling one
 * into a reported warning wherever the target marks it INVALID — the case that matters most
 * for this kind, since a synonym for a package or a database link is dangling by construction
 * when the dependency has not been copied. What is *not* established is whether Oracle
 * marks a never-resolvable synonym at all; where it does not, this finds nothing and the
 * synonym is reported as the plain "created" it also is.
 *
 * The whole schema's invalid objects of the type are read and filtered here rather than named
 * in an `IN` list, for the same reason the foreign-key pass does it: a run can carry two
 * thousand names and Oracle stops at a thousand expressions in one `IN`.
 */
async function oraCopyInvalid(conn: oracledb.Connection, kind: CopyKind, names: Set<string>): Promise<Set<string>> {
  if (!names.size) return new Set();
  const rows = await oraExecRows(
    conn,
    `SELECT object_name AS "name" FROM user_objects WHERE object_type IN (:t, :body) AND status <> 'VALID'`,
    { t: copyStatusTypes(kind)[0], body: copyStatusTypes(kind)[1] ?? copyStatusTypes(kind)[0] }
  );
  return new Set(rows.map((r) => String(r.name)).filter((n) => names.has(n)));
}

/**
 * The statements that recreate one object in another schema.
 *
 * Empty when the object has no readable DDL — an object someone dropped between the plan and
 * the run, a table DBMS_METADATA refuses. The caller reports that as a skip rather than
 * inventing a statement for it.
 */
async function oraCopyObjectDdl(
  conn: oracledb.Connection,
  kind: CopyKind,
  name: string,
  fromSchema: string,
  toSchema: string,
  opts: { enableJobs?: boolean } = {}
): Promise<string[]> {
  // `copyMetadataType` rather than `objectType`: DBMS_METADATA calls it MATERIALIZED_VIEW
  // where the dictionary calls it MATERIALIZED VIEW, and the dictionary's spelling here earns
  // an ORA-31600 naming the parameter rather than the mistake.
  const rows = await oraExecRows(conn, `SELECT dbms_metadata.get_ddl(:t, :n) AS "ddl" FROM dual`, {
    t: copyMetadataType(kind),
    n: name,
  });
  const ddl = rows[0]?.ddl;
  if (ddl == null) return [];
  // A job is a DBMS_SCHEDULER call whose code lives in string arguments, so the qualifiers
  // that matter are inside literals — and it is created switched off unless asked otherwise.
  if (kind === "jobs") {
    return copyStatements(copyJobDdl(retargetSchema(String(ddl), fromSchema, toSchema, { literals: true }), opts.enableJobs === true));
  }
  return copyStatements(retargetSchema(String(ddl), fromSchema, toSchema));
}

/**
 * Add the foreign keys of the tables this run put in the target.
 *
 * The second half of leaving `REF_CONSTRAINTS` out of `CREATE TABLE`. A foreign key names a
 * second table, so it cannot be part of the statement that creates the first one without
 * making the order the tables are copied in matter — and the order is alphabetical, which puts
 * plenty of children before their parents. Deferring them to here is what makes a copied
 * schema come out with its referential integrity intact whatever order the tables arrived in.
 *
 * Each constraint is read and run on its own rather than through `GET_DEPENDENT_DDL` for the
 * whole table, so one foreign key pointing at a table nobody copied is one reported failure
 * instead of a table's worth of them. What the target already has is read once and skipped:
 * re-running a copy is expected, and a constraint that is already there is not an error to
 * report — Oracle would raise ORA-02264 on the name, which says nothing useful about why.
 */
async function oraCopyForeignKeys(
  srcConn: oracledb.Connection,
  tgtConn: oracledb.Connection,
  tables: Set<string>,
  fromSchema: string,
  toSchema: string,
  deadline: number
): Promise<{ results: ObjectCopyFkResult[]; timedOut: boolean }> {
  const results: ObjectCopyFkResult[] = [];
  if (!tables.size) return { results, timedOut: false };

  // the whole schema's foreign keys, filtered here rather than with an IN list: a run can
  // carry two thousand table names and Oracle stops at a thousand expressions in one IN
  const all = await oraExecRows(
    srcConn,
    `SELECT constraint_name AS "name", table_name AS "table" FROM user_constraints
     WHERE constraint_type = 'R' ORDER BY table_name, constraint_name`
  );
  const wanted = all.filter((r) => tables.has(String(r.table)));
  if (!wanted.length) return { results, timedOut: false };

  const present = new Set(
    (
      await oraExecRows(tgtConn, `SELECT constraint_name AS "name" FROM user_constraints WHERE constraint_type = 'R'`)
    ).map((r) => String(r.name))
  );

  let timedOut = false;
  for (const row of wanted) {
    const name = String(row.name);
    const table = String(row.table);
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    if (present.has(name)) {
      results.push({ table, name, status: "skipped", reason: `Already in ${toSchema}.` });
      continue;
    }
    try {
      const rows = await oraExecRows(srcConn, `SELECT dbms_metadata.get_ddl('REF_CONSTRAINT', :n) AS "ddl" FROM dual`, {
        n: name,
      });
      const ddl = rows[0]?.ddl;
      if (ddl == null) {
        results.push({ table, name, status: "skipped", reason: "The source has no readable DDL for this constraint." });
        continue;
      }
      for (const sql of copyStatements(retargetSchema(String(ddl), fromSchema, toSchema))) {
        await tgtConn.execute(sql, [], { autoCommit: true });
      }
      results.push({ table, name, status: "created" });
    } catch (e) {
      results.push({ table, name, status: "failed", error: errMsg(e) });
    }
  }
  return { results, timedOut };
}

/**
 * Read the source and the target and describe what a copy would do, without touching either.
 *
 * The plan is what the confirmation dialog is written from, so it counts the same objects the
 * run will walk, using the same query — a preview built from a different list than the run is
 * worse than no preview.
 *
 * It surveys **every** kind and marks which one is chosen, rather than surveying only the
 * chosen one. That is what lets the browser render the whole list of kinds — with a count
 * beside each and the note saying what that kind carries — from the server's own catalogue
 * instead of a copy of it that can drift, and it is what will make the next kind a change to
 * this file alone. Only the chosen kind is counted into `total`, `conflicts` and the cap.
 */
async function oraObjectCopyPlan(
  source: LiveConnection,
  target: LiveConnection,
  kind: CopyKind
): Promise<ObjectCopyPlan> {
  const sourceSchema = source.user.toUpperCase();
  const targetSchema = target.user.toUpperCase();
  const srcConn = await getOraConn(source);
  const names = new Map<CopyKind, string[]>();
  let baseObjects = new Map<string, string>();
  let targetSystemSchema = false;
  let existing: Set<string>;
  try {
    for (const k of ALL_COPY_KINDS) names.set(k, await oraCopyList(srcConn, k));
    if (copyKindSpec(kind).requiresTable) baseObjects = await oraCopyBaseObjects(srcConn, kind);
    const tgtConn = await getOraConn(target);
    try {
      targetSystemSchema = await oraUserIsSystem(target, tgtConn);
      existing = await oraCopyExisting(tgtConn, ALL_COPY_KINDS);
    } finally {
      await tgtConn.close();
    }
  } finally {
    await srcConn.close();
  }

  const breakdown: ObjectCopyKindSummary[] = OBJECT_COPY_KINDS.map((spec) => {
    const of = names.get(spec.kind) ?? [];
    return {
      kind: spec.kind,
      label: spec.label,
      note: spec.note,
      replaceNote: spec.replaceNote,
      hasTablespace: spec.hasTablespace,
      replaceInPlace: spec.replaceInPlace,
      activates: spec.activates === true,
      baseLabel: copyBaseLabel(spec.kind),
      selected: spec.kind === kind,
      total: of.length,
      conflicts: of.filter((n) => existing.has(`${spec.kind} ${n}`)).length,
    };
  });

  // `existing` was read for every kind, so what the target has is already in hand: an index
  // whose table is not among them — or a trigger whose table *and* view are not — is one the
  // run will skip, and saying so here is what lets the picker show it before anything is
  // attempted rather than after.
  const baseKinds = copyBaseKinds(kind);
  const items: ObjectCopyItem[] = (names.get(kind) ?? []).map((name) => {
    const base = baseObjects.get(name);
    const haveBase = !!base && baseKinds.some((k) => existing.has(`${k} ${base}`));
    return {
      name,
      existsInTarget: existing.has(`${kind} ${name}`),
      ...(base && !haveBase ? { missingBase: base } : {}),
    };
  });

  return {
    sourceId: source.id,
    sourceName: source.name,
    sourceSchema,
    targetId: target.id,
    targetName: target.name,
    targetSchema,
    kind,
    label: copyKindSpec(kind).label,
    breakdown,
    items,
    total: items.length,
    conflicts: items.filter((i) => i.existsInTarget).length,
    blocked: items.filter((i) => i.missingBase).length,
    cap: OBJECT_COPY_MAX_OBJECTS,
    overCap: items.length > OBJECT_COPY_MAX_OBJECTS,
    targetReadOnly: !!target.readOnly,
    targetSystemSchema,
    sameSchema: sameOracleSchema(source, target),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Run the copy: one source session and one target session, one kind of object.
 *
 * A failure does not stop the run. `oraApplyTableDdl` stops on the first error because it is
 * applying one table's ordered script, where everything after the failure depends on it; this
 * is hundreds of independent objects, and one table with a missing grant must not cost the
 * other two hundred. Every object is attempted and every outcome is reported, which is also
 * what makes a second run useful: re-running with "skip" fills in only what failed.
 *
 * `names` is the objects the caller picked, already intersected with the source listing by
 * `normalizeNames`, or null for every object of the kind. It is applied against a *fresh*
 * listing rather than trusted as a list of things to fetch, so a name that has been dropped
 * since the plan was read simply is not there to copy.
 */
async function oraObjectCopy(
  source: LiveConnection,
  target: LiveConnection,
  kind: CopyKind,
  existing: CopyExisting,
  opts: { names: string[] | null; preserveTablespace: boolean; enableJobs?: boolean }
): Promise<ObjectCopyResult> {
  const t0 = Date.now();
  const deadline = t0 + OBJECT_COPY_BUDGET_MS;
  const sourceSchema = source.user.toUpperCase();
  const targetSchema = target.user.toUpperCase();
  const spec = copyKindSpec(kind);
  const objects: ObjectCopyObjectResult[] = [];
  const foreignKeys: ObjectCopyFkResult[] = [];
  /** what this run left standing in the target, and therefore owes foreign keys to */
  const landed = new Set<string>();
  let timedOut = false;
  let stopped: ObjectCopyResult["stopped"];
  /** what the skip lines of the objects after a stop say about it */
  let stopCause = "ORA-01031: insufficient privileges";

  let srcConn = await getOraConn(source);
  try {
    await oraCopyPrepareMetadata(srcConn, opts.preserveTablespace);
    let tgtConn = await getOraConn(target);
    // A dropped or replaced object someone else is using would otherwise block for ever;
    // ten seconds turns that into one reported failure instead of a stalled request.
    const prepareTarget = (c: oracledb.Connection) => c.execute(`ALTER SESSION SET ddl_lock_timeout = ${OBJECT_COPY_DDL_LOCK_S}`).catch(() => {});
    try {
      await prepareTarget(tgtConn);

      // A kind built on something needs the target read for that too — the same query with
      // another type or two in its IN list, which is what makes the check below cost nothing.
      const baseKinds = copyBaseKinds(kind);
      const present = await oraCopyExisting(tgtConn, [kind, ...baseKinds]);
      const baseObjects = baseKinds.length ? await oraCopyBaseObjects(srcConn, kind) : new Map<string, string>();
      const wanted = opts.names ? new Set(opts.names) : null;
      for (const name of await oraCopyList(srcConn, kind)) {
        if (wanted && !wanted.has(name)) continue;
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        const base = { name, statements: 0 };
        if (stopped) {
          objects.push({ ...base, status: "skipped", reason: `Not attempted — the copy stopped at ${stopped.object} (${stopCause}).` });
          continue;
        }
        const tObj = Date.now();
        let running = "";
        const already = present.has(`${kind} ${name}`);
        if (already && existing === "skip") {
          objects.push({ ...base, status: "skipped", reason: `Already in ${targetSchema} — left as it is.` });
          // it is in the target, so its foreign keys are still this run's business: the second
          // pass fills in the ones the target is missing and leaves the ones it has
          landed.add(name);
          continue;
        }
        // An index cannot be created before its table is there, and neither can a trigger
        // before the table or view it fires for. Oracle's own answer to that is ORA-00942 on
        // the CREATE, which names neither the object nor the one it wanted; this names both
        // and says which run to do first.
        const baseObject = baseObjects.get(name);
        if (baseObject && !baseKinds.some((k) => present.has(`${k} ${baseObject}`))) {
          objects.push({
            ...base,
            status: "skipped",
            reason: `${baseObject} is not in ${targetSchema} — copy the ${copyBaseLabel(kind)} first, then run this again.`,
          });
          continue;
        }
        try {
          const statements = await oraCopyObjectDdl(srcConn, kind, name, sourceSchema, targetSchema, { enableJobs: opts.enableJobs });
          if (!statements.length) {
            objects.push({ ...base, status: "skipped", reason: "The source has no readable DDL for this object." });
            continue;
          }
          // Replacing a view is the `CREATE OR REPLACE` the source itself emitted. Dropping it
          // first would throw away the grants on it and invalidate every view built on it, to
          // make room for a statement that was going to overwrite it anyway.
          if (already && !spec.replaceInPlace) {
            const drop = dropStatement(kind, name);
            if (drop) {
              running = drop;
              await tgtConn.execute(drop, [], { autoCommit: true });
            }
          }
          for (const sql of statements) {
            running = sql;
            await tgtConn.execute(sql, [], { autoCommit: true });
          }
          objects.push({ ...base, status: already ? "replaced" : "created", statements: statements.length, ms: Date.now() - tObj });
          landed.add(name);
        } catch (e) {
          // `running` is empty when the source could not even produce the DDL
          const where = running ? "target" : "source";
          const internal = copyInternalError(errMsg(e), where);
          objects.push({
            ...base, status: "failed", error: withNetworkHint(errMsg(e), (running ? target : source).host), ms: Date.now() - tObj,
            ...(running ? { sql: running.slice(0, 20000) } : {}),
            ...(internal ? { internalError: { ...internal, where } } : {}),
          });
          // An internal error usually takes the session with it (NJS-500 on the next call), and
          // every object after this one would then fail for that reason instead of its own.
          // A fresh session is cheap next to a run of two hundred false failures.
          if (copyConnectionLost(errMsg(e))) {
            try {
              if (running) {
                await tgtConn.close().catch(() => {});
                tgtConn = await getOraConn(target);
                await prepareTarget(tgtConn);
              } else {
                await srcConn.close().catch(() => {});
                srcConn = await getOraConn(source);
                await oraCopyPrepareMetadata(srcConn, opts.preserveTablespace);
              }
            } catch (re) {
              stopCause = `the ${where} session was lost and could not be reopened`;
              stopped = {
                object: name, error: errMsg(e),
                advice: `The ${where} session was lost after this error and could not be reopened (${errMsg(re)}), so the run stopped here.`,
              };
            }
          }
          // A missing privilege is the account's problem, not this object's: every object after
          // it would fail the same way, so stop here and say what to grant instead.
          // ORA-27486 is the scheduler's own spelling of the same refusal.
          if (/ORA-01031|ORA-27486/.test(errMsg(e))) stopped = { object: name, error: errMsg(e), ...copyPrivilegeAdvice(kind, targetSchema, !running) };
        }
      }

      // Second pass, once every table this run is responsible for exists in the target — the
      // point of having taken the foreign keys out of CREATE TABLE in the first place.
      if (spec.foreignKeys && !timedOut && !stopped) {
        const fks = await oraCopyForeignKeys(srcConn, tgtConn, landed, sourceSchema, targetSchema, deadline);
        foreignKeys.push(...fks.results);
        timedOut = timedOut || fks.timedOut;
      }

      // The other kind of second pass: a view is created FORCE, so it lands whether or not the
      // target has what it selects from, and a run that only reported the CREATEs would call
      // that a success. One query says which of the ones just created are invalid, and each of
      // those is still a created object — with the one sentence that says it does not work yet.
      if (spec.compiled) {
        const made = objects.filter((o) => o.status === "created" || o.status === "replaced");
        // A run stopped on a session it could not reopen has nothing to ask; the failures stand.
        const invalid = await oraCopyInvalid(tgtConn, kind, new Set(made.map((o) => o.name))).catch(() => new Set<string>());
        // Which of those are invalid in the source as well: the copy did not break them, so
        // they are reported apart from the ones that only the target cannot compile.
        let originInvalid = new Set<string>();
        if (invalid.size) {
          try { originInvalid = await oraCopyInvalid(srcConn, kind, invalid); } catch { /* all count as new */ }
        }
        const errTypes = { t: copyStatusTypes(kind)[0], body: copyStatusTypes(kind)[1] ?? copyStatusTypes(kind)[0] };
        const errSql = `SELECT name AS "name", type AS "type", line AS "line", position AS "pos", text AS "text"
                 FROM user_errors WHERE type IN (:t, :body) AND attribute = 'ERROR' ORDER BY name, type, sequence`;
        const fill = async (conn: oracledb.Connection, byName: Map<string, ObjectCopyObjectResult>, field: "compileErrors" | "originErrors") => {
          if (!byName.size) return;
          try {
            for (const r of await oraExecRows(conn, errSql, errTypes)) {
              const o = byName.get(String(r.name));
              if (!o || (o[field]?.length ?? 0) >= 20) continue;
              (o[field] ??= []).push(`${r.type} line ${r.line}:${r.pos} — ${String(r.text ?? "").trim()}`);
            }
          } catch { /* the flag still stands without the detail */ }
        };
        const fresh = new Map<string, ObjectCopyObjectResult>();
        const inherited = new Map<string, ObjectCopyObjectResult>();
        for (const o of made) {
          if (!invalid.has(o.name)) continue;
          if (originInvalid.has(o.name)) {
            o.originInvalid = true;
            inherited.set(o.name, o);
          } else {
            o.warning = `Created, but ${targetSchema} reports invalid compilation (including any package or type body). Check compilation errors and dependencies, then recompile.`;
            fresh.set(o.name, o);
          }
        }
        // user_errors says why, per object — the target's for the new problems, the source's
        // for the ones that were already there
        await fill(tgtConn, fresh, "compileErrors");
        await fill(srcConn, inherited, "originErrors");
      }
    } finally {
      await tgtConn.close().catch(() => {});
    }
  } finally {
    await srcConn.close().catch(() => {});
  }

  const count = (s: ObjectCopyObjectResult["status"]) => objects.filter((o) => o.status === s).length;
  // Same idea as the DDL apply log: what happened is on the server's console and on disk, so a
  // failure can still be read after the browser tab is gone.
  console.log(`[object-copy] ${source.name} -> ${target.name} ${spec.label}: ${count("created")} created, ${count("replaced")} replaced, ${count("skipped")} skipped, ${count("failed")} failed, ${objects.filter((o) => o.warning).length} invalid, ${objects.filter((o) => o.originInvalid).length} invalid in origin (${Date.now() - t0} ms)`);
  for (const o of objects) {
    if (o.status === "failed") console.log(`[object-copy]   FAILED ${o.name}: ${o.error}${o.internalError ? ` [internal error in ${o.internalError.where}]` : ""}`);
    else if (o.warning) console.log(`[object-copy]   INVALID ${o.name}: ${(o.compileErrors ?? []).join(" | ") || "no detail in user_errors"}`);
    else if (o.originInvalid) console.log(`[object-copy]   INVALID IN ORIGIN ${o.name}: ${(o.originErrors ?? []).join(" | ") || "no detail in user_errors"}`);
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, "object-copy.jsonl"), JSON.stringify({
      at: new Date(t0).toISOString(), source: source.name, target: target.name, kind, existing, timedOut, elapsedMs: Date.now() - t0,
      objects: objects.map((o) => ({ ...o, ...(o.sql ? { sql: o.sql.slice(0, 4000) } : {}) })), foreignKeys,
    }) + "\n", { mode: 0o600 });
  } catch (e) {
    console.warn(`[object-copy] could not write the log: ${errMsg(e)}`);
  }
  return {
    sourceName: source.name,
    sourceSchema,
    targetName: target.name,
    targetSchema,
    kind,
    label: spec.label,
    existing,
    objects,
    foreignKeys,
    created: count("created"),
    replaced: count("replaced"),
    skipped: count("skipped"),
    failed: count("failed"),
    invalid: objects.filter((o) => o.warning).length,
    invalidInOrigin: objects.filter((o) => o.originInvalid).length,
    fksCreated: foreignKeys.filter((f) => f.status === "created").length,
    fksFailed: foreignKeys.filter((f) => f.status === "failed").length,
    timedOut,
    ...(stopped ? { stopped } : {}),
    elapsedMs: Date.now() - t0,
    ...(objects.length ? {} : { note: `Nothing to copy — ${sourceSchema} has no ${spec.label.toLowerCase()}.` }),
  };
}

/** The system privilege a schema needs to create each kind of object in itself. */
const COPY_CREATE_PRIVILEGE: Record<CopyKind, string> = {
  sequences: "CREATE SEQUENCE", tables: "CREATE TABLE", indexes: "CREATE TABLE", views: "CREATE VIEW",
  mviews: "CREATE MATERIALIZED VIEW", synonyms: "CREATE SYNONYM", packages: "CREATE PROCEDURE",
  procedures: "CREATE PROCEDURE", functions: "CREATE PROCEDURE", types: "CREATE TYPE", triggers: "CREATE TRIGGER",
  jobs: "CREATE JOB",
};

/** What to do about an ORA-01031 — worded for whoever has to ask a DBA for the grant. */
function copyPrivilegeAdvice(kind: CopyKind, targetSchema: string, readingSource: boolean): { advice: string; fix?: string } {
  if (readingSource) {
    return { advice: "The source account could not read this object's DDL. Ask a DBA to let it read its own metadata (DBMS_METADATA), or connect to the source as the owning schema." };
  }
  const priv = COPY_CREATE_PRIVILEGE[kind];
  const extra = kind === "mviews" ? ", CREATE TABLE" : "";
  return {
    advice:
      `${targetSchema} is not allowed to create ${copyKindSpec(kind).label.toLowerCase()} in the target. Ask a DBA to run the grant below while connected as a privileged user (e.g. SYSTEM), then reconnect the target and run the copy again. ` +
      `The privilege must be granted directly to ${targetSchema} — one that only comes through a role may not count. ` +
      `If ${targetSchema} already has it, the object reads from another schema: that schema's owner must grant SELECT on those objects directly to ${targetSchema}.`,
    fix: `GRANT ${priv}${extra} TO ${targetSchema};`,
  };
}

/* ---------------- HTTP API ---------------- */

const app = express();

/** Named :id routes always have one segment; reject unexpected array parameters. */
function routeId(req: express.Request): string {
  const id = req.params.id;
  return typeof id === "string" ? id : "";
}

/**
 * `req.ip` reads the raw socket address unless Express is told otherwise — behind the
 * TLS-terminating reverse proxy this app expects for anything beyond loopback (see
 * docs/deployment.md), that address is the proxy's own. Every client sharing that proxy
 * would then share one cooldown bucket in the auth throttle below: a single attacker, or
 * one user mistyping their password, could 429 everyone else behind it. Trusting
 * `X-Forwarded-For` unconditionally is its own hole — an untrusted client could forge the
 * header and pin its failures on someone else's address — so this stays off unless
 * `DATAFORGE_TRUST_PROXY` says how far to trust it (hop count, or a proxy/CIDR list; see
 * https://expressjs.com/en/guide/behind-proxies.html for the accepted values).
 */
const TRUST_PROXY = process.env.DATAFORGE_TRUST_PROXY ?? "";
if (TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);

/**
 * Host guard — the first thing every request meets.
 *
 * The same-origin guard further down compares `Origin` against `Host`, and a browser fills
 * both in from the URL the page was loaded from, so they always agree with each other. That
 * makes the check self-satisfying under DNS rebinding: a page served from
 * `attacker.example:3001`, whose DNS record is flipped to 127.0.0.1 once it has loaded, sends
 * `Origin: http://attacker.example:3001` and `Host: attacker.example:3001`, matches itself,
 * and reaches the API. On the default install — no token, no accounts — that is the whole
 * API: the connection list, arbitrary SQL, and `POST /api/users` to plant an Administrator.
 *
 * Pinning the names this server answers to closes it. The attacker controls DNS, not which
 * names appear in this allowlist. Literal IP addresses are accepted unconditionally because
 * rebinding needs a *name* to re-point — a browser resolves nothing for `192.168.1.5` — so a
 * LAN install reached by address keeps working with no extra configuration.
 *
 * It runs ahead of the auth middleware so it also covers the unauthenticated bootstrap
 * state, which is exactly where the damage would be greatest.
 */
/**
 * Real validation rather than a hand-rolled pattern: `net.isIP` is what Node itself uses to
 * decide whether a string is an address, so it can't be fooled by something merely
 * IP-*shaped* — a loose bracketed-hex-and-colons regex previously treated non-addresses like
 * `[dead]` as a "literal IP" and let them through as one.
 */
function isIpLiteral(bare: string): boolean {
  if (bare.startsWith("[") && bare.endsWith("]")) return isIPv6(bare.slice(1, -1));
  return isIPv4(bare);
}

/**
 * Strips a trailing `:<port>`, keeping a bracketed IPv6 literal intact — `null` for anything
 * that isn't a well-formed authority. A bracketed host must end at its `]`, followed by
 * nothing or exactly `:<port>`; trailing junk like `[::1]attacker.com` used to be truncated
 * at the first `]` and silently accepted as `[::1]`, letting a Host this guard never actually
 * validated ride through on another literal's name. A bare host is held to the same rule: a
 * name followed by anything other than `:<port>` — `localhost:evil`, `127.0.0.1:3001:evil` —
 * used to truncate at the first `:` and be accepted as the bare name instead of rejected.
 */
function stripPort(host: string): string | null {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) return null; // unterminated bracket
    const rest = host.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return null;
    return host.slice(0, end + 1);
  }
  const colon = host.indexOf(":");
  if (colon < 0) return host;
  const rest = host.slice(colon);
  if (!/^:\d+$/.test(rest)) return null;
  return host.slice(0, colon);
}
function isAllowedHost(header: string | undefined): boolean {
  if (!header) return false; // HTTP/1.1 requires Host; a request without one names nothing
  const host = header.toLowerCase();
  if (ALLOWED_HOSTS.has(host)) return true;
  const bare = stripPort(host);
  if (!bare) return false;
  return ALLOWED_HOSTS.has(bare) || isIpLiteral(bare);
}
app.use((req, res, next) => {
  if (isAllowedHost(req.headers.host)) return next();
  return res.status(403).json({
    error: "This server does not answer to that host name. Add it to DATAFORGE_ALLOWED_HOSTS if it is legitimate.",
  });
});

/**
 * gzip the responses that are worth it. The built SPA is a single ~950 kB bundle that the
 * backend serves itself in production, and result payloads are JSON — both compress by
 * roughly 4-5x, which is the difference between a snappy first load and a visible one over
 * anything slower than loopback.
 *
 * Registered first so it also covers the static SPA mounted at the end of this file.
 * The default 1 kB threshold is left alone: below that, the gzip header costs more than
 * the saving.
 */
app.use(compression());

/**
 * HTTP Basic auth protects every API and UI route on a LAN deployment, and now also
 * establishes *who* is asking, for role enforcement. Two credentials are accepted:
 *
 * - `dataforge` / DATAFORGE_AUTH_TOKEN — the original break-glass credential. Always
 *   Administrator, independent of the accounts below, so a forgotten password can never
 *   lock the workspace out entirely as long as this is configured.
 * - a workspace account's email / password, checked against `users`.
 *
 * With no token and no accounts configured, the server stays exactly as open as before:
 * no prompt, full access, role "Administrator" for everyone. Browser requests retain the
 * header for same-origin API calls, so no application credential is stored in JS.
 *
 * Because Basic replays that credential on every request, a verified result is cached for a
 * few minutes (`authCache`) and the derivation itself runs off the event loop; repeated
 * failures from one address meet a cooldown before reaching scrypt at all. See
 * `verifyPassword` for why that matters.
 */
app.use((req, res, next) => {
  if (!AUTH_TOKEN && users.size === 0) {
    res.locals.role = "Administrator" as Role;
    return next();
  }
  const header = req.headers.authorization ?? "";
  const encoded = header.match(/^Basic\s+(.+)$/i)?.[1];
  const decoded = encoded ? Buffer.from(encoded, "base64").toString("utf8") : "";
  const sep = decoded.indexOf(":");
  const username = sep >= 0 ? decoded.slice(0, sep) : "";
  const password = sep >= 0 ? decoded.slice(sep + 1) : "";

  const admitToken = () => {
    res.locals.role = "Administrator" as Role;
    res.locals.userName = "dataforge (break-glass token)";
    next();
  };
  const admitUser = (user: StoredUser) => {
    res.locals.role = user.role;
    res.locals.userEmail = user.email;
    res.locals.userName = user.name;
    next();
  };
  const challenge = () => {
    res.setHeader("WWW-Authenticate", 'Basic realm="Oracle DataForge", charset="UTF-8"');
    res.status(401).json({ error: "Authentication required." });
  };

  // A request carrying no credential is the *first half* of the Basic handshake, not a
  // guess: the browser asks once with nothing, gets the challenge, and retries with the
  // password. A page load opens several of those at once, so counting them would let an
  // ordinary first visit trip the cooldown before anyone could type anything. Only a
  // credential that was presented and rejected counts against the limit.
  if (!encoded) return challenge();

  // A credential verified earlier skips the derivation, but never the status check: an
  // account suspended between requests stops here even if its entry is still warm.
  const cacheKey = encoded ? createHash("sha256").update(header).digest("base64") : "";
  if (cacheKey) {
    const hit = authCache.get(cacheKey);
    if (hit && hit.expires > Date.now()) {
      if (hit.email === null) return admitToken();
      const cached = users.get(hit.email);
      if (cached && cached.status === "Active") return admitUser(cached);
    }
    if (hit) authCache.delete(cacheKey);
  }

  const cooldown = authCooldownRemaining(req.ip ?? "");
  if (cooldown > 0) {
    res.setHeader("Retry-After", String(Math.ceil(cooldown / 1000)));
    return res.status(429).json({ error: "Too many failed sign-in attempts. Try again shortly." });
  }

  if (AUTH_TOKEN && username === "dataforge") {
    // Compared as UTF-8 bytes rather than JavaScript string length: timingSafeEqual throws
    // on a length mismatch, so a multi-byte token used to surface as a 500, not a 401.
    const supplied = Buffer.from(password, "utf8");
    const expected = Buffer.from(AUTH_TOKEN, "utf8");
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
      rememberAuth(cacheKey, null);
      return admitToken();
    }
  }

  const user = users.get(username.toLowerCase());
  const active = user?.status === "Active";
  const { salt, hash } = active ? user : DUMMY_CREDENTIAL;
  const verification = authConcurrency.run(req.ip ?? "", () => verifyPassword(password, salt, hash));
  if (!verification) {
    res.setHeader("Retry-After", "1");
    return res.status(429).json({ error: "Too many sign-in checks in progress. Try again shortly." });
  }
  verification.then((ok) => {
    // Unknown and suspended accounts use the same bounded derivation as active accounts.
    if (!active || !ok) {
      recordAuthFailure(req.ip ?? "", username);
      return challenge();
    }
    // scrypt just spent real wall-clock time off the event loop. Re-fetch rather than
    // trust the closed-over `user`: the account may have been suspended, or its password
    // rotated, while the derivation was in flight, and admission must reflect that, not
    // the credentials that were current when the request arrived.
    const current = users.get(username.toLowerCase());
    if (!current || current.status !== "Active" || current.salt !== salt || current.hash !== hash) {
      return challenge();
    }
    rememberAuth(cacheKey, current.email);
    admitUser(current);
  }, next); // a rejected derivation reaches the error handler instead of hanging the request
});

/** Administrator/Developer only — everything that changes Oracle data, DDL, the connection
 *  registry, or writes to GitHub. Analyst and Viewer are read tiers, enforced per-endpoint. */
function requireFullAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (FULL_ACCESS_ROLES.includes(res.locals.role as Role)) return next();
  return res.status(403).json({ error: "Your role does not have access to this feature." });
}

/** Only an Administrator manages workspace accounts — a stricter bar than the general
 *  read/write split, since this endpoint can grant or revoke everyone else's access. */
function requireAdministrator(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (res.locals.role === "Administrator") return next();
  return res.status(403).json({ error: "Only an Administrator can manage workspace users." });
}

/**
 * Schema-metadata routes beyond the Data Browser's table view: object source, dependency
 * graphs, ERD, table/routine designs and their stats, storage and advisor detail, and the
 * invalid-object list. Everyone but Analyst may read them.
 *
 * Analyst's ceiling is the exact single-table preview statement (`roleQueryDenial`), which
 * is *narrower* than what Viewer's arbitrary-SELECT access already reaches — Viewer can
 * already `SELECT` a package's dependent objects or its stored source through the worksheet,
 * so gating these routes at "not Analyst" rather than "Viewer and above spelled out" tracks
 * the SQL-level boundary already in force, not a new one.
 */
function requireSchemaMetadataAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (res.locals.role !== "Analyst") return next();
  return res.status(403).json({ error: "Analyst access is limited to browsing table data." });
}

/**
 * Same-origin guard — the API has no authentication, so the browser's origin is the
 * only thing standing between it and any web page the user happens to have open.
 * `cors()` (wildcard `Access-Control-Allow-Origin: *`) actively removed that barrier:
 * any site could read `GET /api/connections` and POST arbitrary SQL to `/query`
 * cross-origin, because there are no cookies for the browser's credential rules to
 * withhold. Requests carrying an `Origin` that is not this server or the dev frontend
 * are now refused.
 *
 * Same-origin requests (the container's own SPA, curl, Invoke-RestMethod) send no
 * `Origin` at all and are unaffected; reaching :8080 from another machine on the LAN
 * still works, because that page's origin *is* this server.
 */
const DEV_ORIGINS = new Set(
  [5173, 4173].flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`])
);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    const allowed = DEV_ORIGINS.has(origin) || origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
    if (!allowed) {
      return res.status(403).json({ error: "Cross-origin requests are not allowed by this server." });
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
  }
  next();
});
app.use(express.json({ limit: "16mb" })); // generous headroom for CSV/JSON imports

app.get("/api/health", (_req, res) => res.json({ ok: true, connections: registry.size }));

registerAiRoutes(app, {
  settingsFile: path.join(DATA_DIR, "ai-settings.json"),
  encryptionKey: CREDENTIALS_KEY,
  resolveTarget: (id, signal) => {
    const selected = registry.get(id);
    if (!selected) return null;
    return {
      name: selected.name,
      assertAvailable: () => aiConnections.assertConnected(selected),
      schema: selected.user.toUpperCase(),
      query: async (sql, binds, maxRows) => {
        signal.throwIfAborted();
        if (registry.get(id) !== selected) throw new Error("Selected connection changed. Start a new AI request.");
        // Dedicated short-lived session: never join or commit a worksheet transaction.
        return aiConnections.withConnection(selected, () => getOraConn(selected), async conn => {
          const cancel = () => { void conn.break().catch(() => {}); };
          try {
            signal.throwIfAborted();
            if (registry.get(id) !== selected) throw new Error("Selected connection changed. Start a new AI request.");
            conn.callTimeout = 15000;
            signal.addEventListener("abort", cancel, { once: true });
            const result = await conn.execute<Record<string, unknown>>(sql, binds, {
              outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows, fetchArraySize: Math.min(maxRows, 100),
            });
            return result.rows ?? [];
          } finally { signal.removeEventListener("abort", cancel); }
        }, (conn, drop) => conn.close({ drop }).catch(() => {}), signal);
      },
    };
  },
});

/** Tells the browser who it's actually authenticated as, so the UI reflects the role the
 *  server will enforce instead of a client-chosen guess. */
app.get("/api/session", (_req, res) => {
  res.json({
    role: res.locals.role as Role,
    email: (res.locals.userEmail as string | undefined) ?? null,
    name: (res.locals.userName as string | undefined) ?? null,
    accountsConfigured: users.size > 0,
  });
});

/**
 * Change the signed-in account's own password. Deliberately not Administrator-gated: it only
 * ever touches the account the request authenticated as, and the current password has to be
 * presented again, so a session someone walked away from cannot be used to lock its owner out.
 *
 * Basic auth has no server-side session to re-issue, so the browser goes on sending the old
 * credential and every later request 401s — the caller is told to sign in again, and the UI
 * says so rather than leaving the app looking broken.
 */
app.post("/api/session/password", async (req, res) => {
  const email = res.locals.userEmail as string | undefined;
  const user = email ? users.get(email) : undefined;
  if (!user) {
    return res.status(400).json({
      error: users.size === 0
        ? "This workspace has no accounts yet, so there is no password to change. Create one in Administration first."
        : "You are signed in with the break-glass token, which has no stored account. Sign in as a workspace account to change its password.",
    });
  }
  const current = String(req.body?.currentPassword ?? "");
  const next = String(req.body?.newPassword ?? "");
  const { salt, hash } = user;
  if (!(await verifyPassword(current, salt, hash))) return res.status(400).json({ error: "That is not your current password." });
  if (next.length < 8) return res.status(400).json({ error: "The new password must be at least 8 characters." });
  if (next === current) return res.status(400).json({ error: "The new password is the same as the current one." });
  // scrypt just spent real wall-clock time off the event loop. Re-fetch rather than trust
  // the closed-over `user`: it could have been suspended, or its password already changed
  // by someone else, while the derivation was in flight.
  const target = email ? users.get(email) : undefined;
  if (!target || target.status !== "Active" || target.salt !== salt || target.hash !== hash) {
    return res.status(409).json({ error: "Your account changed while this request was in flight. Sign in again and retry." });
  }
  Object.assign(target, await hashPasswordAsync(next));
  saveUsers();
  res.json({ ok: true, reauthenticate: true });
});

type CreateUserBody = { name?: unknown; email?: unknown; role?: unknown; mfa?: unknown; password?: unknown };
type UpdateUserBody = CreateUserBody & { status?: unknown };

function validateUserFields(body: CreateUserBody): string | null {
  if (!String(body.name ?? "").trim()) return "Enter a name.";
  if (!/^\S+@\S+\.\S+$/.test(String(body.email ?? ""))) return "Enter a valid email address.";
  if (!ROLES.includes(body.role as Role)) return "Choose a valid role.";
  return null;
}

/** Administrator-only account management. Open to everyone until the first account
 *  exists (see the auth middleware above) — that first call is how a fresh install
 *  bootstraps its own Administrator without a chicken-and-egg login problem. */
app.get("/api/users", requireAdministrator, (_req, res) => {
  res.json({ users: [...users.values()].map(toPublicUser) });
});

app.post("/api/users", requireAdministrator, (req, res) => {
  const body = req.body as CreateUserBody;
  const bad = validateUserFields(body);
  if (bad) return res.status(400).json({ error: bad });
  const email = String(body.email).trim().toLowerCase();
  if (users.has(email)) return res.status(409).json({ error: "A user with that email already exists." });
  const password = String(body.password ?? "");
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  const user: StoredUser = {
    id: `user${Date.now()}`, name: String(body.name).trim(), email, role: body.role as Role,
    status: "Active", mfa: !!body.mfa, ...hashPassword(password), createdAt: new Date().toISOString(),
  };
  users.set(email, user);
  saveUsers();
  res.json({ user: toPublicUser(user) });
});

app.put("/api/users/:id", requireAdministrator, (req, res) => {
  const existing = [...users.values()].find((u) => u.id === routeId(req));
  if (!existing) return res.status(404).json({ error: "Unknown user." });
  const body = req.body as UpdateUserBody;
  const bad = validateUserFields(body);
  if (bad) return res.status(400).json({ error: bad });
  const email = String(body.email).trim().toLowerCase();
  const other = users.get(email);
  if (other && other.id !== existing.id) return res.status(409).json({ error: "A user with that email already exists." });
  const role = body.role as Role;
  const status = body.status === "Suspended" ? "Suspended" : "Active";
  if (wouldOrphanAdministrators(existing.id, role, status)) {
    return res.status(400).json({ error: "This would leave the workspace with no active Administrator." });
  }
  const updated: StoredUser = {
    ...existing, name: String(body.name).trim(), email, role, status, mfa: !!body.mfa,
    ...(String(body.password ?? "").length >= 8 ? hashPassword(String(body.password)) : {}),
  };
  if (email !== existing.email) users.delete(existing.email);
  users.set(email, updated);
  saveUsers();
  res.json({ user: toPublicUser(updated) });
});

app.post("/api/users/:id/status", requireAdministrator, (req, res) => {
  const existing = [...users.values()].find((u) => u.id === routeId(req));
  if (!existing) return res.status(404).json({ error: "Unknown user." });
  const status = req.body?.status === "Suspended" ? "Suspended" : "Active";
  if (wouldOrphanAdministrators(existing.id, undefined, status)) {
    return res.status(400).json({ error: "This would leave the workspace with no active Administrator." });
  }
  existing.status = status;
  saveUsers();
  res.json({ user: toPublicUser(existing) });
});

app.delete("/api/users/:id", requireAdministrator, (req, res) => {
  const existing = [...users.values()].find((u) => u.id === routeId(req));
  if (!existing) return res.json({ ok: true });
  if (wouldOrphanAdministrators(existing.id, undefined, "Suspended")) {
    return res.status(400).json({ error: "This would leave the workspace with no active Administrator." });
  }
  users.delete(existing.email);
  saveUsers();
  res.json({ ok: true });
});

type GitHubSyncRequest = { repositoryUrl?: unknown; branch?: unknown; directory?: unknown; object?: unknown; type?: unknown; source?: unknown };

/** Accept only a normal github.com owner/repository URL; the caller never chooses an API host. */
function parseGitHubRepository(value: unknown): { owner: string; repo: string } | null {
  const raw = String(value ?? "").trim().replace(/\.git$/i, "");
  const match = raw.match(/^(?:https?:\/\/github\.com\/|git@github\.com:|github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}

function gitHubSourcePath(directory: string, object: string, type: string) {
  const safeDir = directory.replace(/^\/+|\/+$/g, "").split("/").filter((p) => /^[A-Za-z0-9_.-]+$/.test(p)).join("/");
  const safeName = object.toLowerCase().replace(/[^a-z0-9_$#]/gi, "_");
  const normalized = type.toUpperCase().replace(/\s+BODY$/, " BODY");
  const ext = normalized === "PACKAGE" ? "pks" : normalized === "PACKAGE BODY" ? "pkb" : normalized === "PROCEDURE" ? "prc" : normalized === "FUNCTION" ? "fnc" : normalized === "TRIGGER" ? "trg" : "sql";
  return `${safeDir ? `${safeDir}/` : ""}${safeName}.${ext}`;
}

app.post("/api/github/sync", requireFullAccess, async (req, res) => {
  if (!GITHUB_TOKEN) return res.status(503).json({ error: "GitHub sync is not configured on this server. Set GITHUB_TOKEN and restart Dataforge." });
  const body = req.body as GitHubSyncRequest;
  const repo = parseGitHubRepository(body.repositoryUrl);
  const object = String(body.object ?? "").trim();
  const type = String(body.type ?? "").trim();
  const branch = String(body.branch ?? "main").trim();
  const directory = String(body.directory ?? "database/plsql").trim();
  const source = String(body.source ?? "");
  if (!repo || !object || !type || !branch || !source) return res.status(400).json({ error: "Repository URL, branch, object, type, and source are required." });
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || source.length > 4 * 1024 * 1024) return res.status(400).json({ error: "The branch or source content is invalid." });
  // GITHUB_REPOSITORY is guaranteed non-null here — startup throws if GITHUB_TOKEN is set
  // without it. The request's repositoryUrl is still parsed above (so a malformed value
  // gets the normal 400), but it no longer decides where the write goes: the pinned
  // owner/repo does, compared case-insensitively since GitHub's own routing is.
  if (repo.owner.toLowerCase() !== GITHUB_REPOSITORY!.owner.toLowerCase() || repo.repo.toLowerCase() !== GITHUB_REPOSITORY!.repo.toLowerCase()) {
    return res.status(403).json({
      error: `This server only syncs to ${GITHUB_REPOSITORY!.owner}/${GITHUB_REPOSITORY!.repo}. Update the repository setting to match, or ask an operator to change GITHUB_REPOSITORY.`,
    });
  }
  if (GITHUB_BRANCH && branch !== GITHUB_BRANCH) {
    return res.status(403).json({ error: `This server only syncs to the "${GITHUB_BRANCH}" branch.` });
  }
  const filePath = gitHubSourcePath(directory, object, type);
  const apiPath = `https://api.github.com/repos/${encodeURIComponent(GITHUB_REPOSITORY!.owner)}/${encodeURIComponent(GITHUB_REPOSITORY!.repo)}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${GITHUB_TOKEN}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Oracle-DataForge" };
  try {
    const existing = await fetch(`${apiPath}?ref=${encodeURIComponent(branch)}`, { headers });
    let sha: string | undefined;
    if (existing.ok) sha = (await existing.json() as { sha?: string }).sha;
    else if (existing.status !== 404) return res.status(existing.status).json({ error: `GitHub could not read ${filePath}: ${await existing.text()}` });
    const message = `Dataforge: compile ${type.toUpperCase()} ${object.toUpperCase()}`;
    const saved = await fetch(apiPath, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ message, content: Buffer.from(source.endsWith("\n") ? source : `${source}\n`, "utf8").toString("base64"), branch, ...(sha ? { sha } : {}) }) });
    if (!saved.ok) return res.status(saved.status).json({ error: `GitHub could not write ${filePath}: ${await saved.text()}` });
    const result = await saved.json() as { commit?: { sha?: string; html_url?: string } };
    return res.json({ ok: true, path: filePath, commit: result.commit?.sha ?? null, url: result.commit?.html_url ?? null });
  } catch (e) {
    return res.status(502).json({ error: `GitHub sync failed: ${errMsg(e)}` });
  }
});

async function runTest(cfg: ConnConfig) {
  const bad = validate(cfg);
  if (bad) return { ok: false, error: bad };
  const started = Date.now();
  try {
    const version = await oraTest(cfg);
    return { ok: true, version, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: withNetworkHint(errMsg(e), cfg.host) };
  }
}

/**
 * Saved connections, metadata only. The browser used to be the sole owner of this
 * list (localStorage), so opening the app from another browser or machine showed
 * "No connections yet" while the backend still held them — with their passwords and
 * no way to reach them. This lets the frontend rehydrate from the registry.
 * The password is destructured away rather than omitted by hand, so a new field
 * added to ConnConfig cannot silently start leaking through here.
 */
app.get("/api/connections", (_req, res) => {
  const connections = [...registry.values()].map((c) => {
    const { password: _pw, walletPassword: _wp, oracleMaintained: _om, ...safe } = c;
    return safe;
  });
  res.json({ connections });
});

registerConnectionPasswordRoute(app, {
  getConnection: id => registry.get(id), users, authToken: AUTH_TOKEN,
  dummyCredential: DUMMY_CREDENTIAL, verifyPassword, authConcurrency,
  authCooldownRemaining, recordAuthFailure,
});

/* ---------------- Uploading an Oracle Cloud wallet ------------------------------------
 * The wallet zip is the whole endpoint definition for an Autonomous Database: host, port,
 * service names and the certificate to present, all inside the file Oracle Cloud hands you.
 * So a wallet connection is made by uploading that zip rather than by typing an endpoint —
 * this unpacks it, keeps the two files Thin mode reads, and answers with the services it
 * found so the user can pick one.
 *
 * Full access only, like every route that writes to `data/`. What lands on disk is a private
 * key, and an upload with no connection saved after it is swept up by `pruneWallets`.
 */
app.post("/api/wallets", requireFullAccess, (req, res) => {
  const b64 = String(req.body?.data ?? "");
  if (!b64) return res.status(400).json({ error: "No wallet file was uploaded." });
  // base64 runs ~4/3 the size of the bytes; refuse an oversized upload before decoding it.
  if (b64.length > WALLET_ZIP_MAX_BYTES * 2) {
    return res.status(413).json({ error: `That file is larger than the ${WALLET_ZIP_MAX_BYTES / 1024 / 1024} MB a wallet zip may be.` });
  }
  let files: WalletFiles;
  try {
    files = extractWallet(Buffer.from(b64, "base64"));
  } catch (e) {
    return res.status(400).json({ error: errMsg(e) });
  }

  let id: string;
  try {
    id = storeWallet(files);
  } catch (e) {
    console.error("Could not store the uploaded wallet:", e);
    return res.status(500).json({ error: "The wallet could not be written to disk." });
  }
  console.log(`Stored an Oracle Cloud wallet as ${id} — requested by ${(res.locals.userName as string | undefined) ?? (res.locals.role as Role)}`);
  res.json({
    walletId: id,
    services: parseTnsNames(files["tnsnames.ora"]),
    needsPassword: walletNeedsPassword(files["ewallet.pem"]),
  });
});

/** The services in an already-uploaded wallet — what the edit form repopulates from. */
app.get("/api/wallets/:id", requireFullAccess, (req, res) => {
  if (!isWalletId(routeId(req))) return res.status(400).json({ error: "Not a wallet id." });
  const services = walletServices(routeId(req));
  if (!services) return res.status(404).json({ error: "That wallet is no longer on this server — upload the wallet zip again." });
  const pem = readWallet(routeId(req))?.["ewallet.pem"] ?? "";
  res.json({ walletId: routeId(req), services, needsPassword: walletNeedsPassword(pem) });
});

/**
 * Dials whatever host and port the caller supplies, saved connection or not — the one probe
 * endpoint with no existing registry entry behind it, so it is also the one a read-tier role
 * has no legitimate reason to call: there is no connection to test *before* it exists. Full
 * access only. `/:id/test`, `/disconnect` and `/reconnect` stay open to every role on
 * purpose (see the comment above `sameEndpoint`, and PR #11): opening a session is how
 * Analyst and Viewer reach anything at all, not a registry or data mutation.
 */
app.post("/api/connections/test", requireFullAccess, async (req, res) => {
  res.json(await runTest(resolveWalletEndpoint(pickConfig(req.body))));
});

/**
 * A stored password may only ever be replayed to the endpoint it was stored for.
 *
 * Both `/:id/test` and `PUT /:id` accept an empty password to mean "keep the saved
 * one" — a real convenience, but combined with a caller-supplied host it turned the
 * app into a credential-harvesting oracle: point a saved connection at a rogue
 * server, and the backend dials out and authenticates with the real password
 * (Oracle hands over an O5LOGON exchange that can be attacked offline). Reusing the secret therefore
 * requires the whole endpoint identity to match what it was saved against.
 */
const SAME_ENDPOINT_ERROR =
  "The server, port, user, engine or wallet changed — re-enter the password for the new destination.";
const sameEndpoint = (a: ConnConfig, b: ConnConfig) =>
  a.engine === b.engine &&
  a.host === b.host &&
  Number(a.port) === Number(b.port) &&
  a.user === b.user &&
  // The database / service name is deliberately not compared: it picks a service on the
  // same server, port and user, so the stored password goes to no new destination.
  // A wallet is part of the destination's identity: swapping in a different wallet points
  // the same alias at a different Autonomous Database, which is exactly the substitution
  // the stored-password rule exists to stop.
  a.authMode === b.authMode &&
  (a.walletId ?? "") === (b.walletId ?? "");

/**
 * The two connections are the same Oracle schema on the same database.
 *
 * `sameEndpoint` is deliberately case-sensitive about the username, because it guards
 * replaying a stored password and the conservative answer there is "not the same
 * destination". Oracle is not: `hr` and `HR` are one account, and a copy of a schema onto
 * itself — which with "replace" drops every object and recreates it from a dictionary it is
 * in the middle of changing — is exactly what the copy refusal exists to stop. So this folds
 * the case that one does not, and leaves the wallet out of it: two saved connections reaching
 * the same database through different copies of the same wallet are still the same schema.
 */
const sameOracleSchema = (a: ConnConfig, b: ConnConfig) =>
  a.engine === b.engine &&
  a.host === b.host &&
  Number(a.port) === Number(b.port) &&
  (a.database ?? "") === (b.database ?? "") &&
  a.user.trim().toUpperCase() === b.user.trim().toUpperCase();

/**
 * Fills a blank password with the stored one, for the endpoint it was stored against.
 * Returns the reason it may not be reused, or null once `cfg` is ready to connect with.
 */
function reuseStoredSecrets(cfg: ConnConfig, saved: LiveConnection): string | null {
  const needsWalletPassword = cfg.authMode === "wallet" && !cfg.walletPassword && !!saved.walletPassword;
  if (cfg.password && !needsWalletPassword) return null;
  if (!sameEndpoint(cfg, saved)) return SAME_ENDPOINT_ERROR;
  if (!cfg.password) cfg.password = saved.password;
  if (needsWalletPassword) cfg.walletPassword = saved.walletPassword;
  return null;
}

/** Test against an existing connection — an empty password means "use the stored one". */
app.post("/api/connections/:id/test", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.json({ ok: false, error: "Unknown connection (backend may have restarted — recreate it)" });
  const cfg = resolveWalletEndpoint(pickConfig(req.body));
  const refused = reuseStoredSecrets(cfg, c);
  if (refused) return res.json({ ok: false, error: refused });
  res.json(await runTest(cfg));
});

app.post("/api/connections", requireFullAccess, (req, res) => {
  const cfg = resolveWalletEndpoint(pickConfig(req.body));
  const bad = validate(cfg);
  if (bad) return res.status(400).json({ error: bad });
  const id = `live${seq++}`;
  registry.set(id, { ...cfg, id });
  saveRegistry();
  // An upload the user abandoned before saving leaves a private key on disk; the first save
  // after it is as good a moment as any to notice nothing points at it.
  pruneWallets();
  res.json({ id });
});

/** Update a saved connection — an empty password keeps the stored one. Pools are recycled. */
app.put("/api/connections/:id", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const cfg = resolveWalletEndpoint(pickConfig(req.body));
  const refused = reuseStoredSecrets(cfg, c);
  if (refused) return res.status(400).json({ error: refused });
  const bad = validate(cfg);
  if (bad) return res.status(400).json({ error: bad });
  try { await closePools(c); } catch (e) { return res.status(409).json({ error: errMsg(e) }); }
  registry.set(c.id, { ...cfg, id: c.id });
  saveRegistry();
  pruneWallets(); // the wallet this connection used to point at may now be unreferenced
  res.json({ ok: true });
});

app.delete("/api/connections/:id", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (c) {
    try { await closePools(c); } catch (e) { return res.status(409).json({ error: errMsg(e) }); }
    registry.delete(c.id);
    saveRegistry();
    pruneWallets();
  }
  res.json({ ok: true });
});

/* ---------------- Portable, passphrase-encrypted export of saved connections ----------
 * `data/connections.json` is encrypted with DATAFORGE_ENCRYPTION_KEY — a key that lives in
 * this server's environment, which makes that file a backup of the registry only for as
 * long as the machine holding the key survives. This endpoint is the portable form: the
 * caller supplies a passphrase, the server derives a key from it and re-encrypts the chosen
 * connections — Oracle passwords included — under that passphrase alone.
 *
 * The result is a credential file whose only protection is what the user typed, so:
 *  - full access only, like every other route that reads or mutates the registry;
 *  - the passphrase floor is higher than the one for workspace accounts. An account
 *    password is guessed online against a server that rate-limits and logs; an export file
 *    is guessed offline, at whatever rate the attacker's hardware allows, forever;
 *  - scrypt runs at a deliberately expensive cost so each of those guesses has to pay.
 *
 * The password is never sent to the browser in the clear on the way out either: the plaintext
 * exists only inside `encryptExport` — connectionExport.ts, where the envelope format lives
 * and where its tests are — and what leaves here is ciphertext.
 */
/**
 * One connection as it appears inside the encrypted payload — the stored config minus the
 * server-assigned id, which is a registry sequence number and means nothing elsewhere.
 *
 * A wallet connection carries its wallet along, inline. `walletId` is a directory name on
 * the machine that wrote the file, so an export without the files themselves would restore
 * to a connection pointing at nothing; the wallet is a few kilobytes, and the envelope it
 * travels in is the same passphrase-encrypted one already carrying the passwords.
 */
type ExportedConnection = ConnConfig & { wallet?: WalletFiles; needsWallet?: boolean };

/** The wallet files of an entry in an uploaded export, or null — every field is untrusted. */
function pickWalletFiles(entry: unknown): WalletFiles | null {
  const raw = (entry as { wallet?: unknown } | null)?.wallet;
  if (!raw || typeof raw !== "object") return null;
  const files: WalletFiles = {};
  for (const name of WALLET_KEPT_FILES) {
    const v = (raw as Record<string, unknown>)[name];
    if (typeof v !== "string" || !v || v.length > WALLET_ZIP_MAX_BYTES) return null;
    files[name] = v;
  }
  return files;
}

/**
 * Export saved connections as one passphrase-encrypted JSON file.
 * Body: `{ password, ids? }` — `ids` omitted means every saved connection.
 */
app.post("/api/connections/export", requireFullAccess, async (req, res) => {
  const passphrase = String(req.body?.password ?? "");
  if (passphrase.length < EXPORT_MIN_PASSPHRASE) {
    return res.status(400).json({ error: `The export passphrase must be at least ${EXPORT_MIN_PASSPHRASE} characters.` });
  }

  const ids: string[] | null = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
  const chosen = ids ? ids.map((id) => registry.get(id)) : [...registry.values()];
  if (chosen.some((c) => !c)) {
    return res.status(404).json({ error: "Unknown connection (backend may have restarted — reload the page)" });
  }
  if (!chosen.length) return res.status(400).json({ error: "Select at least one connection to export." });

  const payload: ExportedConnection[] = (chosen as LiveConnection[]).map(
    ({ name, engine, host, port, user, password, database, readOnly, role, authMode, walletId, walletPassword }) => {
      const wallet = authMode === "wallet" && walletId ? readWallet(walletId) : null;
      return {
        name, engine, host, port, user, password, database, readOnly, role, authMode,
        ...(authMode === "wallet" ? { walletId, walletPassword, ...(wallet ? { wallet } : {}) } : {}),
      };
    }
  );
  const missingWallet = payload.find((c) => c.authMode === "wallet" && !c.wallet);
  if (missingWallet) {
    return res.status(409).json({
      error: `"${missingWallet.name}" uses an Oracle Cloud wallet that is no longer on this server — upload its wallet zip again before exporting.`,
    });
  }

  const file = await encryptExport(payload, passphrase);
  // Credentials leaving the machine is worth a line in the operator's console — the same
  // reasoning as the failed-sign-in log above, and for the same lack of an audit trail.
  console.log(
    `Exported ${payload.length} saved connection(s) with passwords, passphrase-encrypted — requested by ${
      (res.locals.userName as string | undefined) ?? (res.locals.role as Role)
    }`
  );
  res.json({ file, count: payload.length });
});

/* ---------------- Importing an encrypted export back ---------------------------------
 * The other half of the export: hand back the file and its passphrase and the connections
 * inside it become saved connections again — on this machine or on another one.
 *
 * Two endpoints rather than one, because an import writes credentials into the registry and
 * the user should see what is about to land before it does. `/import/preview` decrypts and
 * describes the file (metadata only — no passwords go back to the browser, the same rule as
 * everywhere else); `/import` decrypts again and applies the entries the user picked. The
 * passphrase is therefore sent twice, which costs one extra scrypt derivation and keeps the
 * server free of any half-finished import state.
 *
 * Everything about the envelope is caller-supplied and therefore untrusted; `decryptExport`
 * in connectionExport.ts is where that is dealt with, and where the tests live.
 */
/** Open an uploaded envelope and shape every entry the way a hand-typed connection is
 *  shaped — so an entry from a later export carrying extra fields lands as the fields this
 *  build understands rather than going into the registry unexamined. */
async function decryptExportFile(raw: unknown, passphrase: string): Promise<ExportedConnection[]> {
  const sqlDeveloperEntries = parseSqlDeveloperExport(raw);
  if (sqlDeveloperEntries) {
    return sqlDeveloperEntries.map((entry) => ({
      ...pickConfig(entry),
      ...(entry.needsWallet ? { needsWallet: true } : {}),
    }));
  }
  return (await decryptExport(raw, passphrase)).map((e) => {
    const cfg = pickConfig(e) as ExportedConnection;
    // The id inside the file names a directory on the machine that wrote it and means
    // nothing here; the files travelling with it are what this import can actually use.
    if (cfg.authMode === "wallet") {
      cfg.walletId = "";
      const wallet = pickWalletFiles(e);
      if (wallet) cfg.wallet = wallet;
    }
    return cfg;
  });
}

/**
 * Whether an entry can be imported. A wallet entry cannot be checked against the wallets on
 * this server — it brings its own — so its alias is checked against the tnsnames.ora inside
 * the file, and `validate` is left to the entries that describe a host and a port.
 */
function validateImport(cfg: ExportedConnection): string | null {
  if (cfg.authMode !== "wallet") return validate(cfg);
  if (cfg.needsWallet) return cfg.user ? null : "Username is required";
  if (!cfg.wallet) return "This connection uses an Oracle Cloud wallet that the export file does not carry";
  if (!cfg.database) return "The export does not say which service of the wallet to use";
  if (!parseTnsNames(cfg.wallet["tnsnames.ora"]).some((s) => s.alias.toLowerCase() === cfg.database.trim().toLowerCase())) {
    return `The wallet in the file has no service called "${cfg.database}"`;
  }
  if (!cfg.user) return "Username is required";
  return null;
}

/**
 * Whether an entry points where a saved connection already points.
 *
 * Deliberately not `sameEndpoint`: that one compares `walletId` too, which is a local
 * directory name and therefore never equal across machines — every re-import of a wallet
 * connection would look new and land as a second copy with a second wallet on disk. What
 * identifies an Autonomous Database instead is the host, port and service the alias
 * resolved to, which is what the exporting server stored and what this compares.
 */
const sameImportTarget = (a: ExportedConnection, b: LiveConnection) =>
  a.engine === b.engine &&
  a.authMode === b.authMode &&
  a.host === b.host &&
  Number(a.port) === Number(b.port) &&
  a.user === b.user &&
  (a.database ?? "") === (b.database ?? "");

/** What the browser is told about one entry in an uploaded file — deliberately no password. */
interface ImportPreviewEntry {
  index: number;
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  readOnly: boolean;
  /** the privilege the entry connects with, so an `AS SYSDBA` import is visible before it lands */
  role: ConnectionRole;
  /** `wallet` entries restore the Oracle Cloud wallet that came inside the file with them */
  authMode: AuthMode;
  /** why this entry cannot be imported, when it cannot */
  error?: string;
  needsWallet?: boolean;
  /** the saved connection this entry points at the same place as */
  duplicateOfId?: string;
  duplicateOfName?: string;
}

function describeImport(entries: ExportedConnection[]): ImportPreviewEntry[] {
  return entries.map((cfg, index) => {
    const existing = [...registry.values()].find((c) => sameImportTarget(cfg, c));
    return {
      index,
      name: cfg.name,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      database: cfg.database,
      readOnly: cfg.readOnly,
      role: cfg.role,
      authMode: cfg.authMode,
      error: validateImport(cfg) ?? undefined,
      needsWallet: cfg.needsWallet,
      duplicateOfId: existing?.id,
      duplicateOfName: existing?.name,
    };
  });
}

/** Decrypt an uploaded export and describe what is in it. Writes nothing. */
app.post("/api/connections/import/preview", requireFullAccess, async (req, res) => {
  try {
    const entries = await decryptExportFile(req.body?.file, String(req.body?.password ?? ""));
    res.json({ exportedAt: String(req.body?.file?.exportedAt ?? ""), entries: describeImport(entries) });
  } catch (e) {
    res.status(400).json({ error: errMsg(e) });
  }
});

/**
 * Apply an import. `indexes` selects entries from the file (all of them when omitted), and
 * `mode` decides what happens to an entry pointing at the same engine/host/port/user/service
 * as a saved connection — the same identity the stored-password replay rule uses:
 *
 *   skip    (default) leave the saved connection alone
 *   replace overwrite it in place, keeping its id so tabs and history keep their target
 *
 * An entry pointing somewhere new is always added.
 */
app.post("/api/connections/import", requireFullAccess, async (req, res) => {
  const mode = req.body?.mode === "replace" ? "replace" : "skip";
  let entries: ExportedConnection[];
  try {
    entries = await decryptExportFile(req.body?.file, String(req.body?.password ?? ""));
  } catch (e) {
    return res.status(400).json({ error: errMsg(e) });
  }

  const wanted: number[] = Array.isArray(req.body?.indexes)
    ? [...new Set<number>(req.body.indexes.map(Number))]
    : entries.map((_e, i) => i);
  if (wanted.some((i) => !Number.isInteger(i) || i < 0 || i >= entries.length)) {
    return res.status(400).json({ error: "The selection does not match the file." });
  }
  if (!wanted.length) return res.status(400).json({ error: "Select at least one connection to import." });

  const chosen = wanted.map((i) => entries[i]);
  const invalid = chosen.map((cfg) => validateImport(cfg)).find(Boolean);
  if (invalid) return res.status(400).json({ error: `The file contains a connection this app cannot use: ${invalid}` });

  const added: string[] = [];
  const replaced: string[] = [];
  const skipped: string[] = [];
  for (const entry of chosen) {
    const existing = [...registry.values()].find((c) => sameImportTarget(entry, c));
    if (existing && mode === "skip") {
      skipped.push(existing.name);
      continue;
    }
    // The wallet lands on disk under an id this server issues, replacing the exporting
    // machine's. Written only once the entry is going to be saved, so a skipped duplicate
    // leaves nothing behind.
    const { wallet, needsWallet: _needsWallet, ...cfg } = entry;
    if (cfg.authMode === "wallet" && wallet) {
      try {
        cfg.walletId = storeWallet(wallet);
      } catch (e) {
        console.error("Could not store an imported wallet:", e);
        return res.status(500).json({ error: `The wallet for "${cfg.name}" could not be written to disk.` });
      }
    }
    if (existing) {
      // the pooled sessions belong to the credentials being overwritten
      try { await closePools(existing); } catch (e) { return res.status(409).json({ error: errMsg(e) }); }
      registry.set(existing.id, { ...cfg, id: existing.id });
      replaced.push(cfg.name);
    } else {
      const id = `live${seq++}`;
      registry.set(id, { ...cfg, id });
      added.push(cfg.name);
    }
  }
  if (added.length || replaced.length) {
    saveRegistry();
    pruneWallets(); // a replaced connection's old wallet is now unreferenced
  }
  console.log(
    `Imported connections from an encrypted export — ${added.length} added, ${replaced.length} replaced, ${skipped.length} skipped — requested by ${
      (res.locals.userName as string | undefined) ?? (res.locals.role as Role)
    }`
  );
  res.json({ added, replaced, skipped });
});

/**
 * Disconnect: drop the pooled sessions but keep the saved connection. The next
 * query re-opens a pool lazily, so this is also the way out of a pool left
 * stale by a database or network restart.
 */
app.post("/api/connections/:id/disconnect", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  try {
    const wasOpen = await closePools(c);
    res.json({ ok: true, wasOpen });
  } catch (e) { res.status(409).json({ error: errMsg(e) }); }
});

/** Reconnect: close whatever is open, then prove a fresh session can be established. */
app.post("/api/connections/:id/reconnect", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  try { await closePools(c); } catch (e) { return res.status(409).json({ error: errMsg(e) }); }
  const started = Date.now();
  const availability = aiConnections.capture(c);
  try {
    const version = await oraTest(c);
    if (registry.get(c.id) !== c || !aiConnections.markReconnected(c, availability)) throw new AiConnectionUnavailable();
    res.json({ ok: true, version, ms: Date.now() - started });
  } catch (e) {
    res.json({ ok: false, error: withNetworkHint(errMsg(e), c.host) });
  }
});

app.get("/api/connections/:id/schema", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  try {
    res.json(await oraSchema(c));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** One group of the tree, re-read on its own (the per-type Refresh in the Explorer). */
app.get("/api/connections/:id/schema/group", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const label = String(req.query.label ?? "").trim();
  if (!label) return res.status(400).json({ error: "Missing group label (?label=...)" });
  try {
    const group = await oraGroup(c, label);
    if (!group) return res.status(400).json({ error: `"${label}" is not a schema group on this connection.` });
    res.json(group);
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/**
 * The two object-copy endpoints, both addressed by the **target** connection.
 *
 * Which id is in the path is the whole access-control story: a copy writes to the target and
 * only reads the source, so putting the target in the path is what makes the existing guards
 * cover it without a second set of rules — `requireFullAccess`, the read-only refusal, the
 * Oracle-maintained-schema refusal and the confirmation dialog all already describe "this
 * connection is about to be changed". The source is a body/query parameter and is treated as
 * what it is: a connection this browser must also be allowed to read.
 */
function readCopyRequest(
  src: Record<string, unknown>,
  targetId: string
): CopyRequest | { error: string } {
  const sourceId = String(src.sourceId ?? src.source ?? "").trim();
  if (!sourceId) return { error: "Missing source connection (sourceId)." };
  if (sourceId === targetId) return { error: "The source and the target are the same connection." };
  const existing = String(src.existing ?? "skip").trim().toLowerCase();
  if (existing !== "skip" && existing !== "replace") {
    return { error: `\`existing\` must be "skip" or "replace", not "${existing}".` };
  }
  return {
    sourceId,
    kind: normalizeKind(src.kind),
    existing,
    // left raw on purpose: which of these names are real is a question only the source
    // dictionary can answer, so `normalizeNames` gets them once the listing is in hand
    names: src.names,
    preserveTablespace: src.preserveTablespace === true || src.preserveTablespace === "true",
    enableJobs: src.enableJobs === true || src.enableJobs === "true",
  };
}

interface CopyRequest {
  sourceId: string;
  kind: CopyKind;
  existing: CopyExisting;
  /** the names the caller picked, unvalidated — absent means every object of the kind */
  names: unknown;
  preserveTablespace: boolean;
  /** jobs only: keep the source's enabled state rather than landing every one disabled */
  enableJobs: boolean;
}

/** Both connections, or the reason the copy cannot be set up at all. */
function copyEndpoints(sourceId: string, targetId: string): { source: LiveConnection; target: LiveConnection } | { error: string; status: number } {
  const target = registry.get(targetId);
  if (!target) return { status: 404, error: "Unknown connection (backend may have restarted — recreate it)" };
  const source = registry.get(sourceId);
  if (!source) return { status: 404, error: "Unknown source connection (backend may have restarted — recreate it)" };
  if (source.engine !== "oracle" || target.engine !== "oracle") {
    return { status: 400, error: "Copying objects between connections is Oracle-to-Oracle only." };
  }
  return { source, target };
}

/** What a copy would do, without doing any of it: GET ?source=<id>&kind=tables */
app.get("/api/connections/:id/compare/types", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection." });
  let conn: oracledb.Connection | undefined;
  try {
    const schema = compareSchema(req.query.schema, c.user);
    conn = await getOraConn(c);
    res.json(await compareCatalogTypes(conn, schema));
  } catch (e) { res.status(400).json({ error: errMsg(e) }); }
  finally { await conn?.close().catch(() => {}); }
});

app.get("/api/connections/:id/compare/catalog", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection." });
  let conn: oracledb.Connection | undefined;
  try {
    const schema = compareSchema(req.query.schema, c.user);
    const types = readCatalogTypes(req.query.type);
    conn = await getOraConn(c);
    res.json(await compareCatalog(conn, schema, types));
  } catch (e) { res.status(400).json({ error: errMsg(e) }); }
  finally { await conn?.close().catch(() => {}); }
});

// Comparison only reads dictionary/table data and builds text; it never applies deployment SQL.
app.post("/api/connections/:id/compare", requireSchemaMetadataAccess, async (req, res) => {
  const ends = copyEndpoints(String(req.body?.sourceId ?? ""), routeId(req));
  if ("error" in ends) return res.status(ends.status).json({ error: ends.error });
  const body = req.body ?? {};
  if (!Array.isArray(body.objects) || body.objects.length < 1 || body.objects.length > 500 ||
      body.objects.some((o: unknown) => !o || typeof o !== "object" || typeof (o as { name?: unknown }).name !== "string" || typeof (o as { type?: unknown }).type !== "string")) {
    return res.status(400).json({ error: "Select between 1 and 500 objects." });
  }
  const rowLimit = Number(body.rowLimit ?? 1000);
  if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 10000) return res.status(400).json({ error: "Row limit must be between 1 and 10,000." });
  let source: oracledb.Connection | undefined, target: oracledb.Connection | undefined;
  try {
    const input: SchemaCompareRequest = {
      sourceId: ends.source.id, sourceSchema: compareSchema(body.sourceSchema, ends.source.user),
      targetSchema: compareSchema(body.targetSchema, ends.target.user), objects: body.objects,
      compareData: body.compareData === true, includeStorage: body.includeStorage === true, rowLimit, ...readDeploymentTablespaces(body),
    };
    source = await getOraConn(ends.source);
    target = await getOraConn(ends.target);
    const metadataTimeout = body.includePackageDependencies !== false && input.objects.some(o => /^(PACKAGE|PACKAGE BODY)$/.test(o.type)) ? packageMetadataTimeout() : 60000;
    source.callTimeout = metadataTimeout; target.callTimeout = metadataTimeout;
    if (input.compareData) {
      await source.execute("SET TRANSACTION READ ONLY");
      await target.execute("SET TRANSACTION READ ONLY");
    }
    const src = await compareCatalog(source, input.sourceSchema);
    const dst = await compareCatalog(target, input.targetSchema);
    const expanded = body.includePackageDependencies !== false
      ? await expandPackageSelection(source, src, input.objects)
      : { objects: input.objects, warnings: [] };
    const compared = await compareSchemaObjects(source, target, { ...input, objects: expanded.objects }, src, dst);
    const objects = 'edges' in expanded ? dependencyOrder(compared, expanded.edges).ordered : compared;
    res.json({ sourceSchema: input.sourceSchema, targetSchema: input.targetSchema,
      sourceName: ends.source.name, targetName: ends.target.name, comparedAt: new Date().toISOString(), objects, tableTablespace: input.tableTablespace, indexTablespace: input.indexTablespace, warnings: expanded.warnings });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
  finally {
    await source?.rollback().catch(() => {}); await target?.rollback().catch(() => {});
    await source?.close().catch(() => {}); await target?.close().catch(() => {});
  }
});

app.post("/api/connections/:id/compare/packages", requireSchemaMetadataAccess, async (req, res) => {
  const body = req.body ?? {};
  const ends = copyEndpoints(String(body.sourceId ?? ""), routeId(req));
  if ("error" in ends) return res.status(ends.status).json({ error: ends.error });
  if (!Array.isArray(body.packages) || !body.packages.length || body.packages.length > 100 || body.packages.some((n: unknown) => typeof n !== "string" || !n.length || n.length > 128)) return res.status(400).json({ error: "Select between 1 and 100 source packages." });
  if (body.seedTables !== undefined && (!Array.isArray(body.seedTables) || body.seedTables.length > 100 || body.seedTables.some((n: unknown) => typeof n !== "string" || !n.length || n.length > 128))) return res.status(400).json({ error: "Select up to 100 dependency tables for INSERT export." });
  const rowLimit = Number(body.rowLimit ?? 1000);
  if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 10000) return res.status(400).json({ error: "Row limit must be between 1 and 10,000." });
  let source: oracledb.Connection | undefined, target: oracledb.Connection | undefined;
  try {
    const input = { ...readDeploymentTablespaces(body), sourceId: ends.source.id, sourceSchema: compareSchema(body.sourceSchema, ends.source.user), targetSchema: compareSchema(body.targetSchema, ends.target.user), packages: [...new Set<string>(body.packages)], seedTables: body.seedTables as string[] | undefined, rowLimit };
    source = await getOraConn(ends.source); target = await getOraConn(ends.target);
    source.callTimeout = packageMetadataTimeout(); target.callTimeout = packageMetadataTimeout();
    await source.execute("SET TRANSACTION READ ONLY"); await target.execute("SET TRANSACTION READ ONLY");
    res.json(await buildPackageInstall(source, target, input, ends.source.name, ends.target.name));
  } catch (e) { res.status(400).json({ error: errMsg(e) }); }
  finally {
    await source?.rollback().catch(() => {}); await target?.rollback().catch(() => {});
    await source?.close().catch(() => {}); await target?.close().catch(() => {});
  }
});

app.get("/api/connections/:id/objects/copy", requireSchemaMetadataAccess, async (req, res) => {
  const parsed = readCopyRequest(req.query as Record<string, unknown>, routeId(req));
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const ends = copyEndpoints(parsed.sourceId, routeId(req));
  if ("error" in ends) return res.status(ends.status).json({ error: ends.error });
  try {
    res.json(await oraObjectCopyPlan(ends.source, ends.target, parsed.kind));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), ends.target.host) });
  }
});

/** Run it: body { sourceId, kind?, existing?, confirm? } */
app.post("/api/connections/:id/objects/copy", requireFullAccess, async (req, res) => {
  const parsed = readCopyRequest((req.body ?? {}) as Record<string, unknown>, routeId(req));
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const ends = copyEndpoints(parsed.sourceId, routeId(req));
  if ("error" in ends) return res.status(ends.status).json({ error: ends.error });
  const { source, target } = ends;
  const { kind, existing } = parsed;
  const label = copyKindSpec(kind).label.toLowerCase();

  if (target.readOnly) {
    return res.status(400).json({
      error: `"${target.name}" is read-only — copying ${label} into it is blocked. Edit the connection to disable read-only mode.`,
    });
  }
  // Two saved connections can name the same schema on the same database. Copying it onto
  // itself is not a no-op — with "replace" it drops every object and recreates it from a
  // dictionary it is in the middle of changing — so it is refused rather than confirmed.
  if (sameOracleSchema(source, target)) {
    return res.status(400).json({
      error: `"${source.name}" and "${target.name}" are the same schema on the same database — there is nothing to copy between them.`,
    });
  }

  let plan: ObjectCopyPlan;
  try {
    plan = await oraObjectCopyPlan(source, target, kind);
  } catch (e) {
    return res.status(500).json({ error: withNetworkHint(errMsg(e), target.host) });
  }
  if (plan.targetSystemSchema) {
    return res.status(400).json({
      error: `${plan.targetSchema} is an Oracle-maintained schema — copying objects into it from here is blocked.`,
    });
  }
  // What the caller actually picked, against the listing the plan just read: everything when
  // it named nothing, and exactly nothing when it named only objects the source does not have.
  const names = normalizeNames(parsed.names, plan.items.map((i) => i.name));
  const picked = new Set(names ?? plan.items.map((i) => i.name));
  const total = picked.size;
  const conflicts = plan.items.filter((i) => picked.has(i.name) && i.existsInTarget).length;
  const blocked = plan.items.filter((i) => picked.has(i.name) && i.missingBase).length;

  if (total > plan.cap) {
    return res.status(400).json({
      error: `${total} object(s) is more than this tool copies in one request (cap ${plan.cap}). Copy a smaller selection, or use Data Pump for a schema this size.`,
    });
  }
  // Nothing to do is not something to confirm — the guard exists to describe real changes.
  if (!total) {
    return res.json({
      sourceName: source.name, sourceSchema: plan.sourceSchema,
      targetName: target.name, targetSchema: plan.targetSchema,
      kind, label: plan.label, existing, objects: [], foreignKeys: [],
      created: 0, replaced: 0, skipped: 0, failed: 0, invalid: 0, invalidInOrigin: 0, fksCreated: 0, fksFailed: 0,
      timedOut: false, elapsedMs: 0,
      note: plan.total
        ? `Nothing to copy — none of the ${label} that were asked for are in ${plan.sourceSchema}.`
        : `Nothing to copy — ${plan.sourceSchema} has no ${label}.`,
    } satisfies ObjectCopyResult);
  }

  if (!acknowledged(req)) {
    // What a replacement costs is the kind's own sentence rather than one written here: a
    // dropped table takes its rows with it, a dropped index is a rebuild, a dropped sequence
    // hands out numbers it has already given away, and a view is not dropped at all.
    const conflictLine = conflicts
      ? existing === "replace"
        ? ` ⚠ ${conflicts} of them already exist in ${plan.targetSchema} and will be replaced. ${copyKindSpec(kind).replaceNote}`
        : ` ${conflicts} of them already exist in ${plan.targetSchema} and will be left exactly as they are.`
      : "";
    // Worth its own sentence because it is the one number that says "this run will not do all
    // of what you just asked for": an index whose table is not there yet is reported, not
    // created, and the dialog is the last place to say so before it happens.
    const blockedLine = blocked
      ? ` ${blocked} of them are built on something ${plan.targetSchema} does not have and will be skipped — copy the ${copyBaseLabel(kind)} first if you want them.`
      : "";
    // The tablespace is worth a sentence either way round: preserved, it is the clause that
    // fails the whole copy on a target laid out differently; not preserved, the objects land
    // somewhere other than where they came from, which is not what everyone expects. For a
    // kind that occupies no segment there is nothing to say, and saying it anyway would be
    // the dialog describing something that is not going to happen.
    const tablespaceLine = !copyKindSpec(kind).hasTablespace
      ? ""
      : parsed.preserveTablespace
      ? ` Each one keeps the tablespace it has in ${plan.sourceSchema}, and fails if ${target.name} has no tablespace of that name.`
      : ` They are created in ${plan.targetSchema}'s default tablespace.`;
    // The one kind that does something by itself once it exists, so whether it will is said
    // before it happens rather than discovered at the next start date.
    const enableLine = !copyKindSpec(kind).activates
      ? ""
      : parsed.enableJobs
      ? ` Jobs enabled in ${plan.sourceSchema} are enabled in ${plan.targetSchema} too, and start running on their schedule against ${target.name}'s data.`
      : ` Every job is created DISABLED; enable the ones you want in ${plan.targetSchema} afterwards.`;
    return confirmRequired(res, describeOperation({
      level: existing === "replace" && conflicts ? "destructive" : "write",
      verb: `COPY ${copyKindSpec(kind).label.toUpperCase()}`,
      target: plan.targetSchema,
      title: `Copy ${plan.sourceSchema}'s ${label} into ${plan.targetSchema}?`,
      body:
        `${copyCountLabel(kind, total)} from "${source.name}"` +
        (names && total < plan.total ? ` (of ${plan.total})` : "") +
        ` will be created in ${plan.targetSchema} on "${target.name}".` +
        conflictLine +
        blockedLine +
        tablespaceLine +
        enableLine +
        ` ${copyKindSpec(kind).note} Objects that fail are reported and the rest of the copy continues.`,
      confirmLabel:
        existing === "replace" && conflicts ? `Replace and copy ${total} object(s)` : `Copy ${total} object(s)`,
    }));
  }

  try {
    res.json(await oraObjectCopy(source, target, kind, existing, { names, preserveTablespace: parsed.preserveTablespace, enableJobs: parsed.enableJobs }));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), target.host) });
  }
});

const activeDataCopies = new Set<string>();
/** Progress of the running (or most recent) data copy into each target connection. */
const dataCopyProgress = new Map<string, CopyProgress>();
/** Stop handles of running data copies, by target connection id. */
const dataCopyStops = new Map<string, () => void>();
/** Checks one table's WHERE filter against the source and returns how many rows it selects. */
app.post('/api/connections/:id/tables/copy-data/count', requireFullAccess, async (req, res) => {
  const parsed = readCopyRequest(req.body ?? {}, routeId(req));
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });
  const ends = copyEndpoints(parsed.sourceId, routeId(req));
  if ('error' in ends) return res.status(ends.status).json({ error: ends.error });
  const table = req.body?.table, where = req.body?.where;
  if (typeof table !== 'string' || !table || table.length > 128) return res.status(400).json({ error: 'Choose a table.' });
  if (typeof where !== 'string') return res.status(400).json({ error: 'Enter a filter.' });
  const problem = copyFilterError(where);
  if (problem) return res.status(400).json({ error: problem });
  let src: oracledb.Connection | undefined;
  try {
    src = await getOraConn(ends.source);
    src.callTimeout = 60000;
    // The count runs read-only: the filter can only read.
    await src.execute('SET TRANSACTION READ ONLY');
    const counts = await countCopyRows(src, [table], { [table]: where });
    res.json({ count: counts[table] });
  } catch (e) {
    const message = errMsg(e);
    res.status(400).json({ error: /NJS-123/.test(message) ? 'Counting with this filter took longer than 60 seconds. Use indexed columns in the filter.' : message });
  } finally {
    if (src) { const c = src; await c.rollback().catch(() => {}).finally(() => c.close().catch(() => {})); }
  }
});
app.post('/api/connections/:id/tables/copy-data/stop', requireFullAccess, (req, res) => {
  const stop = dataCopyStops.get(routeId(req));
  if (!stop) return res.status(409).json({ error: 'No data copy is running for this target.' });
  stop();
  res.json({ stopping: true });
});
app.get('/api/connections/:id/tables/copy-data/progress', requireSchemaMetadataAccess, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ progress: dataCopyProgress.get(routeId(req)) ?? null });
});
/** Per-round-trip timeout while copying rows; planning queries keep 30 seconds. */
const TABLE_COPY_CALL_TIMEOUT_MS = 10 * 60 * 1000;
app.get('/api/connections/:id/tables/copy-data', requireSchemaMetadataAccess, async (req, res) => {
  const parsed = readCopyRequest(req.query as Record<string, unknown>, routeId(req));
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });
  const ends = copyEndpoints(parsed.sourceId, routeId(req));
  if ('error' in ends) return res.status(ends.status).json({ error: ends.error });
  let conn: oracledb.Connection | undefined;
  let src: oracledb.Connection | undefined;
  try {
    const plan = await oraObjectCopyPlan(ends.source, ends.target, 'tables');
    conn = await getOraConn(ends.target);
    src = await getOraConn(ends.source);
    src.callTimeout = 30000;
    const sourceCounts: Record<string, number> = Object.create(null);
    const countErrors: Record<string, string> = Object.create(null);
    for (const item of plan.items) {
      try { Object.assign(sourceCounts, await countCopyRows(src, [item.name])); }
      catch (e) { countErrors[item.name] = errMsg(e); }
    }
    const targetOccupied = await nonEmptyCopyTables(conn, plan.items.filter(i => i.existsInTarget).map(i => i.name));
    // Informational only: a failed target count leaves the table without one (emptiness above still gates copying).
    const targetCounts: Record<string, number> = Object.create(null);
    conn.callTimeout = 30000;
    for (const item of plan.items.filter(i => i.existsInTarget)) {
      try { Object.assign(targetCounts, await countCopyRows(conn, [item.name])); } catch { /* shown as unavailable */ }
    }
    conn.callTimeout = 0;
    const lobTables = (await lobCopyTables(src)).filter(n => plan.items.some(i => i.name === n));
    res.json({ ...plan, sourceCounts, countErrors, targetOccupied, targetCounts, lobTables, dependencies: await readTableDependencies(conn, plan.targetSchema) });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
  finally { await Promise.allSettled([...(conn ? [conn.close()] : []), ...(src ? [src.close()] : [])]); }
});
app.post('/api/connections/:id/tables/copy-data', requireFullAccess, async (req, res) => {
  const parsed = readCopyRequest(req.body ?? {}, routeId(req));
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });
  const ends = copyEndpoints(parsed.sourceId, routeId(req));
  if ('error' in ends) return res.status(ends.status).json({ error: ends.error });
  const { source, target } = ends;
  if (target.readOnly || sameOracleSchema(source, target)) return res.status(400).json({ error: 'Choose a different, writable target schema.' });
  let src: oracledb.Connection | undefined;
  let dst: oracledb.Connection | undefined;
  let locked = false;
  try {
    const plan = await oraObjectCopyPlan(source, target, 'tables');
    if (plan.targetSystemSchema || plan.sameSchema) return res.status(400).json({ error: 'Copying into this schema is blocked.' });
    const names = req.body.names;
    const limit = parseCopyRowLimit(req.body.rowLimit);
    if ('error' in limit) return res.status(400).json({ error: limit.error });
    const { rowLimit } = limit;
    const lobLimit = parseCopyRowLimit(req.body.lobRowLimit);
    if ('error' in lobLimit) return res.status(400).json({ error: `Row limit for tables with CLOB, NCLOB or JSON columns must be a whole number from 1 to ${TABLE_COPY_MAX_ROWS.toLocaleString('en-US')}, or omitted.` });
    const lobRowLimit = lobLimit.rowLimit;
    const chosen = parseCopyTableRowLimits(req.body.tableRowLimits);
    if ('error' in chosen) return res.status(400).json({ error: chosen.error });
    const filtered = parseCopyTableFilters(req.body.tableFilters);
    if ('error' in filtered) return res.status(400).json({ error: filtered.error });
    const total = parseCopyTotalLimit(req.body.maxTotal);
    if ('error' in total) return res.status(400).json({ error: total.error });
    const { maxTotal } = total;
    if (req.body.truncate !== undefined && typeof req.body.truncate !== 'boolean') return res.status(400).json({ error: 'truncate must be true or false.' });
    const truncate = req.body.truncate === true;
    if (req.body.disableTriggers !== undefined && typeof req.body.disableTriggers !== 'boolean') return res.status(400).json({ error: 'disableTriggers must be true or false.' });
    const disableTriggers = req.body.disableTriggers === true;
    // Tables that already have rows and receive the copied rows on top of them (never truncated).
    const keepRowsInput = req.body.keepRows ?? [];
    if (!Array.isArray(keepRowsInput) || keepRowsInput.length > TABLE_COPY_MAX_TABLES || keepRowsInput.some((n: unknown) => typeof n !== 'string' || !n || n.length > 128)) return res.status(400).json({ error: 'keepRows must be a list of table names.' });
    if (!Array.isArray(names) || !names.length || names.length > TABLE_COPY_MAX_TABLES || new Set(names).size !== names.length || names.some(n => typeof n !== 'string' || !plan.items.some(i => i.name === n && i.existsInTarget))) {
      return res.status(400).json({ error: `Select 1–${TABLE_COPY_MAX_TABLES} distinct tables that exist in both schemas. Create missing tables using Copy objects first.` });
    }
    dst = await getOraConn(target);
    dst.callTimeout = 30000;
    const dependencies = await readTableDependencies(dst, plan.targetSchema);
    // Data is only ever copied into empty tables: tables are committed one by one, so a copy
    // must never mix with, or be mistaken for, rows that were already there.
    const inTarget = plan.items.filter(i => i.existsInTarget).map(i => i.name);
    const occupied = new Set(await nonEmptyCopyTables(dst, inTarget));
    // Only tables that really have rows are "kept"; an empty one is just copied into.
    const keepRows = new Set((keepRowsInput as string[]).filter(n => occupied.has(n)));
    const notEmpty = names.filter((n: string) => occupied.has(n) && !keepRows.has(n));
    if (notEmpty.length && !truncate) return res.status(409).json({ error: `These target tables already contain rows: ${notEmpty.join(', ')}. Choose to insert into them keeping their rows, choose to truncate target tables before copying, empty them, or deselect them, then re-read tables.` });
    // Without truncation, a parent that already has rows in the target is not copied; its rows
    // serve as the parents. With truncation, every selected table is emptied and copied, except
    // kept tables, which are copied only when selected and are never truncated.
    const selection = tableDataSelection(names, truncate ? inTarget : inTarget.filter(n => !occupied.has(n) || keepRows.has(n)), dependencies, { ...(truncate ? { truncateOccupied: occupied } : {}), keepRows });
    const kept = selection.names.filter(n => keepRows.has(n));
    if (selection.overLimit || selection.added.length) return res.status(409).json({ error:
      selection.overLimit ? `Required parent tables exceed the ${TABLE_COPY_MAX_TABLES}-table limit. Use a custom migration.` :
      `Additional tables are required: ${selection.added.join(', ')}${selection.addedChildren.length ? ` (child tables with rows that reference a truncated table: ${selection.addedChildren.join(', ')})` : ''}. Re-read tables and review the updated selection.` });
    src = await getOraConn(source);
    src.callTimeout = 30000;
    await src.execute('SET TRANSACTION READ ONLY');
    // Filters for tables outside this copy are ignored.
    const tableFilters: Record<string, string> = Object.fromEntries(Object.entries(filtered.tableFilters).filter(([n]) => selection.names.includes(n)));
    let sourceCounts: Record<string, number>;
    try { sourceCounts = await countCopyRows(src, selection.names, tableFilters); }
    catch (e) { return res.status(400).json({ error: errMsg(e) }); }
    const lobTables = new Set(lobRowLimit ? (await lobCopyTables(src)).filter(n => selection.names.includes(n)) : []);
    // Rows chosen for tables outside this copy are ignored.
    const tableRowLimits: Record<string, number> = Object.fromEntries(Object.entries(chosen.tableRowLimits).filter(([n]) => selection.names.includes(n)));
    const limitFor = (name: string) => copyRowLimitFor(name, rowLimit, lobRowLimit, lobTables, tableRowLimits);
    const limitNote = [rowLimit ? `at most ${rowLimit.toLocaleString('en-US')} per table` : '', lobTables.size ? `at most ${lobRowLimit!.toLocaleString('en-US')} per table with CLOB, NCLOB or JSON columns (${lobTables.size} table(s))` : '', ...Object.entries(tableRowLimits).map(([n, r]) => `${r.toLocaleString('en-US')} from ${n}`), ...Object.entries(tableFilters).map(([n, w]) => `${n} WHERE ${w}`)].filter(Boolean).join('; ');
    let sourceTotal: number;
    try { sourceTotal = validateCopyCounts(sourceCounts, limitFor, maxTotal); }
    catch (e) { return res.status(400).json({ error: errMsg(e) }); }
    const toTruncate = truncate ? selection.names.filter(n => occupied.has(n) && !keepRows.has(n)) : [];
    // A kept table keeps its rows, so for truncation it counts as outside the selection: its rows
    // referencing a truncated parent would be orphaned.
    const truncateScope = selection.names.filter(n => !keepRows.has(n));
    if (toTruncate.length) {
      const blocked = await truncateBlocker(dst, toTruncate, truncateScope);
      if (blocked) return res.status(409).json({ error: kept.length ? `${blocked} Tables set to keep their rows count as not selected here: ${kept.join(', ')}.` : blocked });
    }
    const triggers = disableTriggers ? await enabledCopyTriggers(dst, selection.names) : [];
    const filledParents = [...new Set(selection.names.flatMap(n => dependencies.filter(d => d.table === n && d.local && d.parent && d.parent !== n && occupied.has(d.parent) && !toTruncate.includes(d.parent) && !selection.names.includes(d.parent)).map(d => d.parent!)))];
    if (!acknowledged(req)) return confirmRequired(res, describeOperation({
      level: toTruncate.length ? 'destructive' : 'write', verb: toTruncate.length ? 'TRUNCATE AND COPY TABLE DATA' : 'COPY TABLE DATA', target: plan.targetSchema,
      title: `Copy data into ${plan.targetSchema}?`,
      body: (toTruncate.length ? `TRUNCATE permanently removes ALL rows from ${toTruncate.length} target table(s) before copying: ${toTruncate.join(', ')}. Truncation cannot be rolled back, even if the copy then fails, and DELETE triggers do not fire. Foreign keys between the selected tables are briefly disabled for the truncation and re-enabled before copying. ` : '') + `Rows to copy: ${sourceTotal.toLocaleString()}${limitNote ? ` (${limitNote})` : ''} from ${plan.sourceSchema} into ${selection.names.length} table(s) on ${target.name}, parents first: ${selection.names.join(' → ')}. ` +
        (kept.length ? `These ${kept.length} table(s) already have rows and keep them; copied rows are added on top, so a copied row with an existing key stops the copy (use a WHERE filter to copy only new rows): ${kept.join(', ')}. ` : '') +
        `Each table is committed as soon as its rows are inserted, so undo only needs to hold one table at a time. If a table fails, it is rolled back, but tables committed before it keep their rows — empty them before retrying. ` +
        `Rows waiting for parent keys are retried after each table; rows whose parent keys never appear${limitNote ? ' (for example, outside the sample)' : ''} are skipped and reported. Foreign keys remain enabled; duplicate keys or other errors stop the copy. ` +
        (filledParents.length ? `Parent tables that already contain rows are not copied; their existing rows are used: ${filledParents.join(', ')}. ` : '') +
        `ALWAYS identities are temporarily changed to BY DEFAULT, then restored; sequences are synchronized after copying. Pause other target writes during copying. Each source table is read as of the moment its copy starts; pause source writes too if the tables must match one point in time. ${disableTriggers ? (triggers.length ? `These ${triggers.length} enabled target trigger(s) are disabled while copying and enabled again afterwards, so they do not run for copied rows (sequences or audit rows they maintain are not updated): ${triggers.map(t => `${t.name} (${t.table})`).join(', ')}. While disabled they also do not run for other sessions' writes. ` : 'The selected target tables have no enabled triggers. ') : 'Target triggers run on attempts, including retries. '}${selection.warnings.join(' ')} Limit: ${maxTotal.toLocaleString()} rows in total across up to ${TABLE_COPY_MAX_TABLES} tables.`,
      confirmLabel: toTruncate.length ? `Truncate ${toTruncate.length} table(s) and copy` : 'Copy data',
    }));
    if (activeDataCopies.has(target.id)) return res.status(409).json({ error: 'A data copy is already running for this target. Wait for it to finish before starting another.' });
    activeDataCopies.add(target.id);
    locked = true;
    const tracker = createCopyProgress({ sourceSchema: plan.sourceSchema, targetSchema: plan.targetSchema,
      tables: selection.names.map(name => ({ name, planned: limitedCopyCount(sourceCounts[name] ?? 0, limitFor(name)) })) });
    dataCopyProgress.set(target.id, tracker.progress);
    const stopper = new AbortController();
    dataCopyStops.set(target.id, () => { tracker.requestStop(); stopper.abort(); });
    tracker.log(`Copy started: ${sourceTotal.toLocaleString('en-US')} rows in ${selection.names.length} table(s) from ${plan.sourceSchema} into ${plan.targetSchema}${limitNote ? ` (${limitNote})` : ''}.`);
    // The read-only transaction only gives the preflight counts one snapshot. End it before
    // copying: holding one snapshot for the whole copy makes every later table read as of the
    // copy's start, which fails with ORA-01555 once the source has overwritten that undo.
    // Each table is now read consistently as of its own query start.
    await src.rollback();
    // Planning queries keep the short timeout; the copy itself fetches and inserts large
    // batches (and LOBs), so each round trip gets far longer before it is treated as hung.
    src.callTimeout = TABLE_COPY_CALL_TIMEOUT_MS;
    dst.callTimeout = TABLE_COPY_CALL_TIMEOUT_MS;
    let truncated: string[] = [];
    let outcome: Awaited<ReturnType<typeof copyTableRows>>;
    try {
      // A stop before truncation truncates nothing; truncation itself is never interrupted.
      if (stopper.signal.aborted) throw new CopyStoppedError();
      if (toTruncate.length) {
        tracker.truncating(toTruncate);
        truncated = await truncateCopyTables(dst, toTruncate, truncateScope);
        tracker.truncated(truncated);
      }
      outcome = await copyTableRows(src, dst, selection.names, { rowLimit, lobRowLimit, tableRowLimits, maxTotal, disableTriggers, onProgress: tracker.event, signal: stopper.signal, tableFilters });
    } catch (e) {
      let message = errMsg(e);
      if (/ORA-01555/.test(message)) message += ` The source could not rebuild a consistent read of this table: its undo was overwritten while the table was being read (the source has too little undo retention for this read). Retry with the source quieter, copy this table with a per-table row limit, or ask the DBA to raise UNDO_RETENTION on the source.`;
      if (/NJS-123/.test(message)) message += ` A single database call ran longer than ${TABLE_COPY_CALL_TIMEOUT_MS / 60000} minutes; check for locks on the target tables or copy the slow table with a per-table row limit.`;
      if (kept.length && /ORA-00001/.test(message)) message += ` A copied row has the same key as a row already in the target. Tables keeping their rows (${kept.join(', ')}) only accept new keys; filter the source with WHERE to copy only rows that aren’t in the target yet.`;
      if (!disableTriggers && /ORA-04088/.test(message)) message += ` A target trigger failed while inserting copied rows. Retry with “Disable target triggers while copying” so triggers do not run for copied rows.`;
      if (truncated.length) message += ` These tables were truncated before the copy started: ${truncated.join(', ')}.`;
      tracker.finish(message);
      throw new Error(message);
    }
    for (const warning of outcome.warnings ?? []) tracker.log(warning, 'warn');
    tracker.finish();
    res.json({ ...outcome, ...(truncated.length ? { truncated } : {}), ...(kept.length ? { kept } : {}) });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
  finally {
    try {
      await Promise.allSettled([
        ...(src ? [(async () => { try { await src.rollback(); } finally { await src.close(); } })()] : []),
        ...(dst ? [dst.close()] : []),
      ]);
    } finally { if (locked) { activeDataCopies.delete(target.id); dataCopyStops.delete(target.id); } }
  }
});

const DBA_AUDIT_FILE = path.join(DATA_DIR, "dba-audit.jsonl");
app.get("/api/connections/:id/dba-audit", requireFullAccess, (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  try { res.json({ entries: readDbaAudit(DBA_AUDIT_FILE, connKey(c)) }); }
  catch { res.status(500).json({ error: "Cannot read the server audit log." }); }
});
app.post("/api/connections/:id/dba-storage", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  if (c.readOnly) return res.status(403).json({ error: "This connection is read-only." });
  if (c.engine !== "oracle") return res.status(400).json({ error: "Oracle is required." });
  let sql: string;
  const change = req.body as StorageChange;
  try { sql = storageChangeSql(change); }
  catch (e) { return res.status(400).json({ error: errMsg(e) }); }
  const operationLabel: Record<string, string> = { create: "Create tablespace", add: "Add file", resize: "Resize file", maxSize: "Set maximum file size", autoextend: "Change automatic growth", readOnly: "Make tablespace read-only", readWrite: "Allow tablespace writes", drop: "Delete tablespace" };
  const warning: Record<string, string> = { create: "Creates a tablespace and allocates storage.", add: "Allocates another file on the database server.", resize: "Changes the file’s total size. A smaller value shrinks it; Oracle may reject shrinking if data occupies the end of the file.", maxSize: "Changes the maximum size to which this file may autoextend. The current file size does not change.", autoextend: "Changes automatic storage consumption. Disabling growth or choosing a low limit can cause future allocations to fail.", readOnly: "Blocks writes to this tablespace and may wait for active transactions.", readWrite: "Enables writes to this tablespace." };
  if (!acknowledged(req)) return res.status(409).json({ error: "Confirmation required", code: "CONFIRM_REQUIRED", confirmation: describeOperation({
    level: "destructive", verb: change.action, target: change.name || change.path,
    title: `${operationLabel[change.action]} on ${c.name}?`,
    body: `${sql}\n\n${change.action === "drop" ? `All objects in this tablespace will be permanently deleted, including their dependent segments in other tablespaces. ${change.deleteFiles ? "Physical files will also be deleted." : "Physical files will be kept."}` : warning[change.action]} Oracle DDL commits implicitly and cannot be rolled back. The attempt and outcome are recorded in the server audit log.`,
    confirmLabel: change.action === "drop" ? "Delete tablespace" : "Apply change",
  }) });
  if (change.action === "drop" && req.body.typedName !== change.name) return res.status(400).json({ error: "Type the exact tablespace name to confirm deletion." });
  const event = { id: randomBytes(16).toString("hex"), connection: connKey(c), connectionName: c.name, actor: res.locals.userEmail ?? res.locals.userName ?? res.locals.role, databaseUser: c.user, action: change.action, target: change.name || change.path, sql };
  try { appendDbaAudit(DBA_AUDIT_FILE, { ...event, outcome: "attempt" }); }
  catch { return res.status(503).json({ error: "Audit log is unavailable. No change was executed." }); }
  let failure: unknown;
  let succeeded = false;
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getOraConn(c);
    await conn.execute(oraPrepare(sql), [], { autoCommit: true });
    succeeded = true;
  } catch (e) { failure = e; }
  finally { if (conn) await conn.close().catch(() => {}); }
  try { appendDbaAudit(DBA_AUDIT_FILE, { ...event, outcome: succeeded ? "success" : "failed", ...(failure ? { error: errMsg(failure) } : {}) }); }
  catch { return res.status(500).json({ error: `Database outcome: ${succeeded ? "change succeeded" : "failed or uncertain"}. Audit completion could not be saved. Do not retry without checking the database. Audit ID: ${event.id}` }); }
  if (!succeeded) return res.status(500).json({ error: `${errMsg(failure)} (Audit ID: ${event.id})` });
  res.json({ ok: true, auditId: event.id });
});

/** Oracle can expose every RAC instance through GV$SESSION; a V$SESSION grant still
 * gives a useful local-instance view when the global view is unavailable. */
function sessionViewUnavailable(error: unknown): boolean {
  return /ORA-(00942|01031)/.test(errMsg(error));
}

app.get("/api/connections/:id/sessions", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  try {
    const conn = await getOraConn(c);
    try {
      let scope: "all-instances" | "local-instance" = "all-instances";
      let result;
      try { result = await conn.execute(globalSessionsSql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 }); }
      catch (error) {
        if (!sessionViewUnavailable(error)) throw error;
        scope = "local-instance";
        result = await conn.execute(localSessionsSql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 });
      }
      const sessions = (result.rows as Record<string, unknown>[] ?? []).map(row =>
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, mapVal(value)]))
      );
      let clientDetailsAvailable = true;
      try {
        const info = await conn.execute(scope === "all-instances" ? globalConnectInfoSql : localConnectInfoSql,
          [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 });
        const bySession = new Map((info.rows as Record<string, unknown>[] ?? []).map(row => [
          `${row.instance}:${row.sid}:${row.serial}`,
          row,
        ]));
        for (const session of sessions) {
          const infoRow = bySession.get(`${session.instance}:${session.sid}:${session.serial}`);
          for (const field of ["clientDriver", "clientVersion", "clientConnection", "clientOciLibrary"] as const) {
            session[field] = mapVal(infoRow?.[field]);
          }
        }
      } catch {
        // The connect-info view is optional. Keep the session list and its PROGRAM/MODULE
        // values even when this database does not expose the driver metadata.
        clientDetailsAvailable = false;
      }
      let resourceDetailsAvailable = true;
      try {
        const stats = await conn.execute(sessionResourcesSql(scope === "all-instances"), [],
          { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 });
        const bySession = new Map((stats.rows as Record<string, unknown>[] ?? []).map(row =>
          [`${row.instance}:${row.sid}:${row.serial}`, row]));
        for (const session of sessions) {
          const row = bySession.get(`${session.instance}:${session.sid}:${session.serial}`);
          for (const [field] of sessionResourceStats) session[field] = mapVal(row?.[field]);
        }
      } catch {
        resourceDetailsAvailable = false;
      }
      res.json({ sessions, scope, clientDetailsAvailable, resourceDetailsAvailable, capturedAt: new Date().toISOString() });
    } finally { await conn.close(); }
  } catch (error) { res.status(500).json({ error: withNetworkHint(errMsg(error), c.host) }); }
});

app.get("/api/connections/:id/sessions/details", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  let identity: { sid: number; serial: number; instance: number };
  try { identity = { sid: sessionIdentifier(req.query.sid), serial: sessionIdentifier(req.query.serial), instance: sessionIdentifier(req.query.instance) }; }
  catch (error) { return res.status(400).json({ error: errMsg(error) }); }
  try {
    const conn = await getOraConn(c);
    try {
      let global = true;
      const targetSql = (all: boolean) => `SELECT s.sql_id AS "sqlId", s.sql_child_number AS "childNumber", s.status AS "status",
        s.event AS "event", s.wait_class AS "waitClass", s.state AS "waitState", s.wait_time_micro / 1000000 AS "waitSeconds",
        s.blocking_instance AS "blockingInstance", s.blocking_session AS "blockingSid"
        FROM ${all ? "gv$session" : "v$session"} s WHERE s.sid = :sid AND s.serial# = :serial
        AND ${all ? "s.inst_id" : "TO_NUMBER(SYS_CONTEXT('USERENV','INSTANCE'))"} = :instance AND s.type = 'USER'`;
      let target;
      try { target = await conn.execute(targetSql(true), identity, { outFormat: oracledb.OUT_FORMAT_OBJECT }); }
      catch (error) {
        if (!sessionViewUnavailable(error)) throw error;
        global = false;
        target = await conn.execute(targetSql(false), identity, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      }
      const session = (target.rows as Record<string, unknown>[] | undefined)?.[0];
      if (!session) return res.status(404).json({ error: "Session ended or is unavailable on this instance." });
      const details: Record<string, unknown> = { ...session, sqlText: null, plan: [], waits: [], capturedAt: new Date().toISOString() };
      const prefix = global ? "gv$" : "v$";
      const instanceWhere = global ? "AND inst_id = :instance" : "";
      const sqlBinds = { sqlId: session.sqlId as string, child: session.childNumber as number, ...(global ? { instance: identity.instance } : {}) };
      if (session.sqlId && session.status === "ACTIVE") {
        try {
          const sql = await conn.execute(`SELECT sql_fulltext AS "sqlText" FROM ${prefix}sql WHERE sql_id = :sqlId AND child_number = :child ${instanceWhere}`,
            sqlBinds, { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchInfo: { sqlText: { type: oracledb.STRING } }, maxRows: 1 });
          details.sqlText = (sql.rows as Record<string, unknown>[] | undefined)?.[0]?.sqlText ?? null;
        } catch (error) { details.sqlError = errMsg(error); }
        try {
          const plan = await conn.execute(`SELECT id AS "id", parent_id AS "parentId", depth AS "depth", operation AS "operation", options AS "options",
            object_owner AS "owner", object_name AS "object", cost AS "cost", cardinality AS "rows", access_predicates AS "access", filter_predicates AS "filter"
            FROM ${prefix}sql_plan WHERE sql_id = :sqlId AND child_number = :child ${instanceWhere} ORDER BY id`,
            sqlBinds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1000 });
          details.plan = plan.rows ?? [];
        } catch (error) { details.planError = errMsg(error); }
      }
      try {
        const waits = await conn.execute(`SELECT e.event AS "event", e.wait_class AS "waitClass", e.total_waits AS "waits",
          e.time_waited_micro / 1000000 AS "timeSeconds", CASE WHEN e.total_waits > 0 THEN e.time_waited_micro / e.total_waits / 1000 END AS "averageMs"
          FROM ${prefix}session_event e JOIN ${prefix}session s ON s.sid = e.sid ${global ? "AND s.inst_id = e.inst_id" : ""}
          WHERE s.sid = :sid AND s.serial# = :serial AND ${global ? "s.inst_id" : "TO_NUMBER(SYS_CONTEXT('USERENV','INSTANCE'))"} = :instance
          ORDER BY e.time_waited_micro DESC`, identity, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 100 });
        details.waits = waits.rows ?? [];
      } catch (error) { details.waitsError = errMsg(error); }
      res.json(details);
    } finally { await conn.close(); }
  } catch (error) { res.status(500).json({ error: withNetworkHint(errMsg(error), c.host) }); }
});

app.post("/api/connections/:id/sessions/kill", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  if (c.readOnly) return res.status(403).json({ error: "This connection is read-only. Edit it to allow killing sessions." });
  let sid: number, serial: number, instance: number;
  try {
    sid = sessionIdentifier(req.body?.sid);
    serial = sessionIdentifier(req.body?.serial);
    instance = sessionIdentifier(req.body?.instance);
  } catch (error) { return res.status(400).json({ error: errMsg(error) }); }
  try {
    const conn = await getOraConn(c);
    try {
      let global = true;
      let target;
      try {
        target = await conn.execute(
          `SELECT username AS "username" FROM gv$session WHERE inst_id = :instance AND sid = :sid AND serial# = :serial AND type = 'USER'`,
          { instance, sid, serial }, { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
      } catch (error) {
        if (!sessionViewUnavailable(error)) throw error;
        global = false;
        target = await conn.execute(
          `SELECT username AS "username" FROM v$session WHERE TO_NUMBER(SYS_CONTEXT('USERENV','INSTANCE')) = :instance AND sid = :sid AND serial# = :serial AND type = 'USER'`,
          { instance, sid, serial }, { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
      }
      if (!target.rows?.length) return res.status(404).json({ error: "Session no longer exists. Refresh the list." });
      await conn.execute(killSessionSql(sid, serial, global ? instance : undefined));
      res.json({ ok: true });
    } finally { await conn.close(); }
  } catch (error) { res.status(500).json({ error: withNetworkHint(errMsg(error), c.host) }); }
});

app.get("/api/connections/:id/dba-management", requireFullAccess, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "DBA Manager requires Oracle." });
  let queries;
  try { queries = selectManagementQueries(req.query.sections); }
  catch (error) { return res.status(400).json({ error: errMsg(error) }); }
  try {
    const conn = await getOraConn(c);
    try {
      const sections: Record<string, { rows: Row[]; error?: string; truncated?: boolean }> = {};
      // One session, sequential reads; missing grants affect only that section.
      for (const [name, sql] of queries) {
        try {
          const result = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 501 });
          const rows = result.rows as Record<string, unknown>[] ?? [];
          sections[name] = { truncated: rows.length > 500, rows: rows.slice(0, 500).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, mapVal(value)]))) };
        } catch (error) {
          sections[name] = { rows: [], error: errMsg(error) };
        }
      }
      res.json({ sections, capturedAt: new Date().toISOString() });
    } finally { await conn.close(); }
  } catch (error) { res.status(500).json({ error: withNetworkHint(errMsg(error), c.host) }); }
});

app.get("/api/connections/:id/tablespace-objects", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "Oracle is required." });
  const tablespace = req.query.tablespace;
  const search = req.query.search ?? "";
  const offset = Number(req.query.offset ?? 0);
  if (typeof tablespace !== "string" || !tablespace || tablespace.length > 128 || typeof search !== "string" || search.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
    return res.status(400).json({ error: "Invalid tablespace search." });
  }
  try {
    const conn = await getOraConn(c);
    try {
      const result = await conn.execute(`SELECT s.owner AS "OWNER", s.segment_name AS "NAME", s.segment_type AS "TYPE", s.partition_name AS "PARTITION", i.table_name AS "TABLE_NAME", ROUND(SUM(s.bytes)/1048576, 2) AS "SIZE_MIB"
        FROM dba_segments s
        LEFT JOIN dba_indexes i ON s.segment_type IN ('INDEX', 'INDEX PARTITION', 'INDEX SUBPARTITION') AND i.owner = s.owner AND i.index_name = s.segment_name
        WHERE s.tablespace_name = :tablespace ${search ? "AND (INSTR(UPPER(s.owner), :search) > 0 OR INSTR(UPPER(s.segment_name), :search) > 0 OR INSTR(UPPER(s.segment_type), :search) > 0 OR INSTR(UPPER(i.table_name), :search) > 0)" : ""}
        GROUP BY s.owner, s.segment_name, s.segment_type, s.partition_name, i.table_name
        ORDER BY SUM(s.bytes) DESC, s.owner, s.segment_name, s.partition_name
        OFFSET :offset ROWS FETCH NEXT 101 ROWS ONLY`, { tablespace, ...(search ? { search: search.toUpperCase() } : {}), offset }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      const rows = (result.rows ?? []) as Record<string, unknown>[];
      res.json({ rows: rows.slice(0, 100).map(row => ({ owner: row.OWNER, name: row.NAME, type: row.TYPE, partition: row.PARTITION, tableName: row.TABLE_NAME, sizeMiB: row.SIZE_MIB })), hasMore: rows.length > 100 });
    } finally { await conn.close(); }
  } catch (error) { res.status(500).json({ error: withNetworkHint(errMsg(error), c.host) }); }
});

app.get("/api/connections/:id/dba", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The DBA Performance Advisor is Oracle-only." });
  try {
    res.json(await oraDba(c));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

app.get("/api/connections/:id/dba/insights", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The DBA Performance Advisor is Oracle-only." });
  try {
    const conn = await getOraConn(c);
    try {
      res.json(await readDbaInsights((sql) => oraRows(conn, sql)));
    } finally {
      await conn.close();
    }
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

app.get("/api/connections/:id/perf", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  try {
    res.json(await oraPerf(c));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

app.get("/api/connections/:id/deps", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing object name (?name=...)" });
  try {
    res.json(await oraDeps(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** ER diagram model from the Oracle catalog: tables, columns, PK/FK flags, FK edges. */
app.get("/api/connections/:id/erd", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  try {
    res.json(await oraErd(c));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Real Oracle execution plan for a statement: body { sql }. */
app.post("/api/connections/:id/explain", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const sql = String(req.body?.sql ?? "").trim();
  if (!sql) {
    return res.json({ engine: c.engine, plan: null, totalCost: 0, error: { message: "Nothing to explain — the worksheet is empty.", code: "DF-0001", line: 1 } });
  }
  const denial = roleQueryDenial(res.locals.role as Role, sql);
  if (denial) {
    return res.json({ engine: c.engine, plan: null, totalCost: 0, error: { message: denial, code: "ROLE-DENIED", line: 1 } });
  }
  // Explaining is a read, but producing the plan is not: Oracle writes rows into
  // plan_table and deletes them again. A read-only connection must not do that, and
  // it must certainly not run the parser over a statement it would refuse to execute.
  if (c.readOnly && !isReadStatement(sql)) {
    return res.json({
      engine: c.engine,
      plan: null,
      totalCost: 0,
      error: { message: "READ-ONLY connection: only read statements can be explained here.", code: "DF-0002", line: 1 },
    });
  }
  try {
    res.json(await oraExplain(c, sql));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Import parsed CSV/JSON rows into a live Oracle table: body ImportBody. */
app.post("/api/connections/:id/import", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — importing data is blocked. Edit the connection to disable read-only mode." });
  const parsed = readImportBody(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const body = parsed.body;
  if (body.rows.length > IMPORT_MAX_ROWS) return res.status(400).json({ error: `Too many rows — the import limit is ${IMPORT_MAX_ROWS.toLocaleString()}.` });
  if (body.rows.length === 0) return res.status(400).json({ error: "The file has no data rows to import." });
  if (!acknowledged(req)) {
    return confirmRequired(res, describeOperation({
      level: "write",
      verb: "IMPORT",
      target: body.table.toUpperCase(),
      title: `Import ${body.rows.length.toLocaleString()} row(s) into ${body.table.toUpperCase()}?`,
      body: `${body.rows.length.toLocaleString()} row(s) will be inserted into ${body.table.toUpperCase()} on "${c.name}"${body.createNew ? " — the table will be created first" : ""}. Inserted rows are not rolled back automatically.`,
      confirmLabel: "Import rows",
    }));
  }
  try {
    res.json(await oraImport(c, body));
  } catch (e) {
    // surface SQL errors (table exists, type mismatch, …) inline rather than as a 500
    res.json({ ok: false, created: false, inserted: 0, table: body.table, error: withNetworkHint(errMsg(e), c.host) });
  }
});

/* ---------------- Compile (Oracle PL/SQL) ---------------- */

/**
 * How each compilable type spells its ALTER, in one place.
 *
 * `REUSE SETTINGS` only where the grammar allows it (views, materialized views and
 * synonyms have no such clause). It matters for a *batch*: without it, recompiling a
 * schema silently re-stamps every object with the current session's PLSQL_OPTIMIZE_LEVEL
 * / PLSQL_CODE_TYPE / PLScope settings. The user asked to fix validity, not to change
 * compiler settings, so the batch keeps each object's own.
 */
const ORA_COMPILE_FORM: Record<string, { verb: string; body?: boolean; reuse: boolean }> = {
  TYPE: { verb: "TYPE", reuse: true },
  PACKAGE: { verb: "PACKAGE", reuse: true },
  VIEW: { verb: "VIEW", reuse: false },
  "MATERIALIZED VIEW": { verb: "MATERIALIZED VIEW", reuse: false },
  FUNCTION: { verb: "FUNCTION", reuse: true },
  PROCEDURE: { verb: "PROCEDURE", reuse: true },
  "TYPE BODY": { verb: "TYPE", body: true, reuse: true },
  "PACKAGE BODY": { verb: "PACKAGE", body: true, reuse: true },
  TRIGGER: { verb: "TRIGGER", reuse: true },
  SYNONYM: { verb: "SYNONYM", reuse: false },
};

/**
 * Compile order: interfaces before the things that implement them, and the objects that
 * depend on everything (triggers, synonyms) last. Not a dependency graph — see
 * oraCompileInvalid, which simply runs more passes until nothing improves. That beats a
 * topological sort here because spec↔body dependencies are legitimately cyclic.
 */
const ORA_COMPILE_RANK = [
  "TYPE", "PACKAGE", "VIEW", "MATERIALIZED VIEW", "FUNCTION",
  "PROCEDURE", "TYPE BODY", "PACKAGE BODY", "TRIGGER", "SYNONYM",
];

const COMPILABLE_TYPES = new Set(Object.keys(ORA_COMPILE_FORM));

/** The one place an ALTER … COMPILE statement is built. Names are always quoted, so a
 *  lowercase or otherwise unusual identifier out of the dictionary compiles as itself. */
function oraCompileStmt(name: string, type: string, reuseSettings = false): string {
  const f = ORA_COMPILE_FORM[type];
  if (!f) throw new Error(`Type ${type} cannot be compiled.`);
  return (
    `ALTER ${f.verb} ${oraQuotedIdent(name)} COMPILE` +
    (f.body ? " BODY" : "") +
    (reuseSettings && f.reuse ? " REUSE SETTINGS" : "")
  );
}

interface CompileResult {
  name: string;
  type: string;
  status: string; // VALID | INVALID | UNKNOWN
  errors: { line: number; position: number; text: string; attribute: string }[];
}

/** ALTER … COMPILE an object and report the resulting status + user_errors. */
async function oraCompile(c: LiveConnection, name: string, type: string): Promise<CompileResult> {
  const stmt = oraCompileStmt(name, type);
  const conn = await getOraConn(c);
  try {
    try {
      await conn.execute(stmt);
    } catch {
      /* ALTER … COMPILE normally succeeds even with errors; a hard failure still lets us report status below */
    }
    const st = await oraRows(conn, `SELECT status FROM user_objects WHERE object_name = :n AND object_type = :t`, { n: name, t: type });
    const errs = await oraRows(
      conn,
      `SELECT line, position, text, attribute FROM user_errors WHERE name = :n AND type = :t ORDER BY sequence`,
      { n: name, t: type }
    );
    return {
      name,
      type,
      status: st.length ? String(st[0].STATUS) : "UNKNOWN",
      errors: errs.map((e) => ({
        line: Number(e.LINE) || 0,
        position: Number(e.POSITION) || 0,
        text: String(e.TEXT ?? ""),
        attribute: String(e.ATTRIBUTE ?? "ERROR"),
      })),
    };
  } finally {
    await conn.close();
  }
}

/** Compile a PL/SQL object (Oracle only): body { name, type } */
app.post("/api/connections/:id/compile", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — ALTER … COMPILE is blocked." });
  const name = String(req.body?.name ?? "").trim().toUpperCase();
  const type = String(req.body?.type ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9_$#]+$/.test(name)) return res.status(400).json({ error: "Invalid object name." });
  if (!COMPILABLE_TYPES.has(type)) return res.status(400).json({ error: `Type ${type || "(empty)"} cannot be compiled.` });
  // Backstop for the editor's read-only gate: recompiling a dictionary object (SYS.STANDARD
  // and friends) can leave the instance unusable, so the editor path refuses outright.
  // The worksheet is still available for a DBA who really means it — that route makes the
  // statement explicit and still goes through the write guard.
  try {
    const oconn = await getOraConn(c);
    try {
      if (await oraUserIsSystem(c, oconn)) {
        return res.status(400).json({
          error: `${c.user.toUpperCase()} is an Oracle-maintained schema — compiling its objects from the editor is blocked. Run the statement from the worksheet if you really intend to.`,
        });
      }
    } finally {
      await oconn.close();
    }
  } catch (e) {
    return res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
  if (!acknowledged(req)) {
    return confirmRequired(res, describeOperation({
      level: "write",
      verb: "COMPILE",
      target: name,
      title: `Compile ${type} ${name}?`,
      body: `ALTER ${type} ${name} COMPILE runs against "${c.name}". Recompiling can invalidate dependent objects until they are recompiled too.`,
      confirmLabel: "Compile",
    }));
  }
  try {
    res.json(await oraCompile(c, name, type));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/* ---------------- Compile invalid objects (schema / group / one object) ----------------
 * The tree already shows what is broken (red icons, "N invalid" per group). This is the
 * other half: fixing it without opening every object by hand.
 */

const COMPILE_MAX_OBJECTS = 500;
const COMPILE_MAX_PASSES = 3;
const COMPILE_BUDGET_MS = 120_000;
const COMPILE_DDL_LOCK_S = 10;

type CompileScope = "schema" | "group" | "object";
type CompileScopeRef =
  | { scope: "schema" }
  | { scope: "group"; group: string }
  | { scope: "object"; name: string };

/** One object to compile, with the tree group it lives in (so the UI can refresh just that group). */
interface CompileTarget { name: string; type: string; group: string }
interface CompileSkipped { name: string; type: string; group: string; reason: string }

interface InvalidReport {
  scope: CompileScope;
  scopeLabel: string;
  targets: CompileTarget[];
  skipped: CompileSkipped[];
  breakdown: { type: string; count: number }[];
  total: number;
  cap: number;
  overCap: boolean;
  readOnly: boolean;
  systemSchema: boolean;
  checkedAt: string;
}

interface CompileObjectResult {
  name: string;
  type: string;
  group: string;
  status: string; // VALID | INVALID | UNKNOWN
  attempts: number;
  errors: { line: number; position: number; text: string; attribute: string }[];
  /** the ORA-… the ALTER itself raised, when user_errors has nothing to say (lock timeout, dropped mid-run) */
  error?: string;
}

interface CompileBatchResult {
  scope: CompileScope;
  scopeLabel: string;
  passes: number;
  attempted: number;
  compiled: number;
  stillInvalid: number;
  /** invalid at the end but not in the original target set — compiling invalidates dependents */
  newlyInvalid: number;
  results: CompileObjectResult[];
  skipped: CompileSkipped[];
  groups: string[];
  timedOut: boolean;
  elapsedMs: number;
  note?: string;
}

const compileKey = (t: { name: string; type: string }) => `${t.type} ${t.name}`;

/** Which tree group an object type is shown under (Views is a pseudo-group, not in ORA_OBJ_GROUPS). */
function oraGroupLabelFor(type: string): string {
  if (type === "VIEW") return "Views";
  const g = ORA_OBJ_GROUPS.find((x) => x.type === type || x.bodyType === type);
  return g?.label ?? "Other";
}

/** Object types a group covers, for group-scoped enumeration. */
function oraGroupTypes(label: string): string[] | null {
  if (label === "Views") return ["VIEW"];
  const g = ORA_OBJ_GROUPS.find((x) => x.label === label);
  if (!g) return null;
  return g.bodyType ? [g.type, g.bodyType] : [g.type];
}

const compileRank = (type: string) => {
  const i = ORA_COMPILE_RANK.indexOf(type);
  return i === -1 ? ORA_COMPILE_RANK.length : i;
};

/** Rows as plain objects, WITHOUT oraRows' error swallowing: a privilege error here would
 *  otherwise read as "nothing is invalid", which is the one answer we must never invent. */
async function oraExecRows(conn: oracledb.Connection, sql: string, binds: Record<string, unknown> = {}) {
  const r = await conn.execute<Record<string, unknown>>(sql, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  return r.rows ?? [];
}

const ORA_INVALID_FULL = `SELECT object_type, object_name FROM user_objects
   WHERE status = 'INVALID' AND object_name NOT LIKE 'BIN$%'`;

/** Every compilable part of one named object, whatever its status (see the object scope). */
const ORA_OBJECT_PARTS = `SELECT object_type, object_name, status FROM user_objects
   WHERE object_name = :n AND object_name NOT LIKE 'BIN$%'
     AND object_type IN ('TYPE','TYPE BODY','PACKAGE','PACKAGE BODY','VIEW',
                         'MATERIALIZED VIEW','FUNCTION','PROCEDURE','TRIGGER','SYNONYM')`;

function skipReason(type: string): string {
  if (type === "INDEX")
    return "UNUSABLE index — rebuild it from the Table Designer (Storage → Rebuild); a compile cannot fix it.";
  return `Oracle has no ALTER … COMPILE for ${type} — fix it from the worksheet.`;
}

/**
 * What a scope would compile. Reads the dictionary; changes nothing.
 *
 * Schema and group scopes take only INVALID objects — a mass "recompile everything" is a
 * foot-gun that invalidates dependents for minutes. Object scope takes every compilable
 * part of the named object regardless of status, because the user pointed at that one
 * thing and forcing a recompile is exactly what SQL Developer's Compile does.
 */
async function oraInvalidTargets(
  conn: oracledb.Connection,
  ref: CompileScopeRef
): Promise<{ targets: CompileTarget[]; skipped: CompileSkipped[] }> {
  const targets: CompileTarget[] = [];
  const skipped: CompileSkipped[] = [];

  if (ref.scope === "object") {
    // exact case first, then the uppercase form: a schema can hold both "product_dv" and
    // PRODUCT_DV, and the dictionary spelling is what has to reach the ALTER
    let rows = await oraExecRows(conn, ORA_OBJECT_PARTS, { n: ref.name });
    if (!rows.length) rows = await oraExecRows(conn, ORA_OBJECT_PARTS, { n: ref.name.toUpperCase() });
    for (const r of rows) {
      const type = String(r.OBJECT_TYPE);
      const name = String(r.OBJECT_NAME);
      targets.push({ name, type, group: oraGroupLabelFor(type) });
    }
    if (!targets.length) {
      // it may exist but not be compilable — say which, instead of "nothing found"
      const other = await oraExecRows(conn, `SELECT object_type, object_name FROM user_objects WHERE object_name IN (:n, :u)`, {
        n: ref.name,
        u: ref.name.toUpperCase(),
      });
      for (const r of other) {
        const type = String(r.OBJECT_TYPE);
        skipped.push({ name: String(r.OBJECT_NAME), type, group: oraGroupLabelFor(type), reason: skipReason(type) });
      }
    }
  } else {
    const wanted = ref.scope === "group" ? oraGroupTypes(ref.group) : null;
    const rows = await oraExecRows(conn, ORA_INVALID_FULL);
    for (const r of rows) {
      const type = String(r.OBJECT_TYPE);
      const name = String(r.OBJECT_NAME);
      if (wanted && !wanted.includes(type)) continue;
      const group = oraGroupLabelFor(type);
      if (ORA_COMPILE_FORM[type]) targets.push({ name, type, group });
      else skipped.push({ name, type, group, reason: skipReason(type) });
    }
    // UNUSABLE indexes are "invalid" in the tree but live in a different dictionary view,
    // and a compile is not what fixes them — list them so the counts still reconcile
    if (ref.scope === "schema" || (ref.scope === "group" && ref.group === "Indexes")) {
      const idx = await oraRows(conn, ORA_UNUSABLE_INDEXES);
      for (const r of idx) {
        const name = String(r.INDEX_NAME);
        skipped.push({ name, type: "INDEX", group: "Indexes", reason: skipReason("INDEX") });
      }
    }
  }

  targets.sort((a, b) => compileRank(a.type) - compileRank(b.type) || a.name.localeCompare(b.name));
  skipped.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return { targets, skipped };
}

const scopeLabelOf = (c: LiveConnection, ref: CompileScopeRef) =>
  ref.scope === "schema" ? `${c.user.toUpperCase()} schema` : ref.scope === "group" ? ref.group : ref.name;

const compileBreakdown = (targets: CompileTarget[]) => {
  const m = new Map<string, number>();
  for (const t of targets) m.set(t.type, (m.get(t.type) ?? 0) + 1);
  return [...m.entries()]
    .sort((a, b) => compileRank(a[0]) - compileRank(b[0]))
    .map(([type, count]) => ({ type, count }));
};

const breakdownText = (b: { type: string; count: number }[]) => b.map((x) => `${x.count} ${x.type}`).join(", ");

/** Run the compile. One pooled connection for the whole batch, like oraApplyTableDdl. */
async function oraCompileInvalid(c: LiveConnection, ref: CompileScopeRef): Promise<CompileBatchResult> {
  const t0 = Date.now();
  const conn = await getOraConn(c);
  try {
    // Without this, a single object someone else is *running* holds a library-cache lock
    // and the ALTER waits forever — one busy package would eat the whole time budget.
    await conn.execute(`ALTER SESSION SET ddl_lock_timeout = ${COMPILE_DDL_LOCK_S}`).catch(() => {});

    const { targets, skipped } = await oraInvalidTargets(conn, ref);
    const scopeLabel = scopeLabelOf(c, ref);
    // Baseline for "did *this run* break something": everything already invalid anywhere in
    // the schema, not just this scope's targets. Comparing against the targets alone would
    // report a group scope's untouched neighbours as collateral damage from the run.
    const invalidBefore = new Set(
      (await oraExecRows(conn, ORA_INVALID_FULL)).map((r) => `${String(r.OBJECT_TYPE)} ${String(r.OBJECT_NAME)}`)
    );
    const attempts = new Map<string, number>();
    const lastErr = new Map<string, string>();
    let remaining = targets;
    let passes = 0;
    let timedOut = false;

    while (remaining.length && passes < COMPILE_MAX_PASSES) {
      passes++;
      for (const t of remaining) {
        if (Date.now() - t0 > COMPILE_BUDGET_MS) { timedOut = true; break; }
        const k = compileKey(t);
        attempts.set(k, (attempts.get(k) ?? 0) + 1);
        try {
          await conn.execute(oraCompileStmt(t.name, t.type, true));
          lastErr.delete(k);
        } catch (e) {
          // ALTER … COMPILE reports "compiled with errors" as a throw; the real verdict is
          // the object's status, read below. A genuine failure (ORA-04021 lock timeout,
          // ORA-04043 dropped mid-run) is kept for the rows user_errors says nothing about.
          lastErr.set(k, errMsg(e));
        }
      }
      const invalidNow = new Set((await oraExecRows(conn, ORA_INVALID_FULL)).map((r) => `${String(r.OBJECT_TYPE)} ${String(r.OBJECT_NAME)}`));
      const next = remaining.filter((t) => invalidNow.has(compileKey(t)));
      // a pass that fixed nothing will not do better on the next one — the rest is
      // genuinely broken, not an ordering artefact
      const noProgress = next.length === remaining.length;
      remaining = next;
      if (timedOut || noProgress) break;
    }

    const invalidEnd = new Set((await oraExecRows(conn, ORA_INVALID_FULL)).map((r) => `${String(r.OBJECT_TYPE)} ${String(r.OBJECT_NAME)}`));
    const errorRows = invalidEnd.size
      ? await oraRows(conn, `SELECT name, type, line, position, text, attribute FROM user_errors ORDER BY name, type, sequence FETCH FIRST 2000 ROWS ONLY`)
      : [];
    const errorsByKey = new Map<string, CompileObjectResult["errors"]>();
    for (const e of errorRows) {
      const k = `${String(e.TYPE)} ${String(e.NAME)}`;
      const list = errorsByKey.get(k) ?? [];
      if (list.length < 10) {
        list.push({
          line: Number(e.LINE) || 0,
          position: Number(e.POSITION) || 0,
          text: String(e.TEXT ?? ""),
          attribute: String(e.ATTRIBUTE ?? "ERROR"),
        });
      }
      errorsByKey.set(k, list);
    }

    const results: CompileObjectResult[] = targets.map((t) => {
      const k = compileKey(t);
      const invalid = invalidEnd.has(k);
      const err = lastErr.get(k);
      return {
        name: t.name,
        type: t.type,
        group: t.group,
        // an object that vanished mid-run is neither valid nor invalid — say UNKNOWN
        status: invalid ? "INVALID" : err && /ORA-04043/.test(err) ? "UNKNOWN" : "VALID",
        attempts: attempts.get(k) ?? 0,
        errors: invalid ? errorsByKey.get(k) ?? [] : [],
        ...(invalid && !(errorsByKey.get(k) ?? []).length && err ? { error: err } : {}),
        ...(!invalid && err && /ORA-04043/.test(err) ? { error: err } : {}),
      };
    });
    results.sort((a, b) => Number(b.status === "INVALID") - Number(a.status === "INVALID") || compileRank(a.type) - compileRank(b.type) || a.name.localeCompare(b.name));

    const stillInvalid = results.filter((r) => r.status === "INVALID").length;
    let newlyInvalid = 0;
    for (const k of invalidEnd) if (!invalidBefore.has(k)) newlyInvalid++;

    return {
      scope: ref.scope,
      scopeLabel,
      passes,
      attempted: targets.length,
      compiled: results.filter((r) => r.status === "VALID").length,
      stillInvalid,
      newlyInvalid,
      results,
      skipped,
      groups: [...new Set(targets.map((t) => t.group))],
      timedOut,
      elapsedMs: Date.now() - t0,
      ...(targets.length ? {} : { note: `Nothing to compile — the dictionary reports no invalid objects in ${scopeLabel}.` }),
    };
  } finally {
    await conn.close();
  }
}

/** Parse + validate the scope of a compile request from a query string or a body. */
function readCompileScope(src: Record<string, unknown>): { ref: CompileScopeRef } | { error: string } {
  const scope = String(src.scope ?? "").trim() || "schema";
  if (scope === "schema") return { ref: { scope: "schema" } };
  if (scope === "group") {
    const group = String(src.group ?? "").trim();
    if (!group) return { error: "Missing group label (?group=…)." };
    if (!oraGroupTypes(group)) return { error: `"${group}" is not a schema group on this connection.` };
    return { ref: { scope: "group", group } };
  }
  if (scope === "object") {
    const name = String(src.name ?? "").trim();
    if (!name) return { error: "Missing object name (?name=…)." };
    if (name.length > 128) return { error: "Object name is too long." };
    return { ref: { scope: "object", name } };
  }
  return { error: `Unknown scope "${scope}" — use schema, group or object.` };
}

/** Preflight: what would be compiled, and what cannot be. A read — never blocked, so the
 *  UI can disable its button with the real reason instead of guessing. */
app.get("/api/connections/:id/compile/invalid", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const parsed = readCompileScope(req.query as Record<string, unknown>);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  try {
    const conn = await getOraConn(c);
    try {
      const systemSchema = await oraUserIsSystem(c, conn);
      const { targets, skipped } = await oraInvalidTargets(conn, parsed.ref);
      const report: InvalidReport = {
        scope: parsed.ref.scope,
        scopeLabel: scopeLabelOf(c, parsed.ref),
        targets,
        skipped,
        breakdown: compileBreakdown(targets),
        total: targets.length,
        cap: COMPILE_MAX_OBJECTS,
        overCap: targets.length > COMPILE_MAX_OBJECTS,
        readOnly: !!c.readOnly,
        systemSchema,
        checkedAt: new Date().toISOString(),
      };
      res.json(report);
    } finally {
      await conn.close();
    }
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Compile the invalid objects of a scope: body { scope, group?|name?, confirm? } */
app.post("/api/connections/:id/compile/invalid", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — ALTER … COMPILE is blocked." });
  const parsed = readCompileScope((req.body ?? {}) as Record<string, unknown>);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const ref = parsed.ref;

  let targets: CompileTarget[];
  try {
    const conn = await getOraConn(c);
    try {
      if (await oraUserIsSystem(c, conn)) {
        return res.status(400).json({
          error: `${c.user.toUpperCase()} is an Oracle-maintained schema — compiling its objects from here is blocked. Run the statements from the worksheet if you really intend to.`,
        });
      }
      targets = (await oraInvalidTargets(conn, ref)).targets;
    } finally {
      await conn.close();
    }
  } catch (e) {
    return res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }

  const scopeLabel = scopeLabelOf(c, ref);
  // Nothing to do is not something to confirm: the guard exists to describe real changes,
  // so an empty scope answers 200 and the UI shows its empty state — no dialog at all.
  if (!targets.length) {
    return res.json({
      scope: ref.scope, scopeLabel, passes: 0, attempted: 0, compiled: 0, stillInvalid: 0, newlyInvalid: 0,
      results: [], skipped: [], groups: [], timedOut: false, elapsedMs: 0,
      note: `Nothing to compile — the dictionary reports no invalid objects in ${scopeLabel}.`,
    } satisfies CompileBatchResult);
  }
  if (targets.length > COMPILE_MAX_OBJECTS) {
    return res.status(400).json({
      error: `${targets.length} invalid object(s) is more than this tool compiles in one request (cap ${COMPILE_MAX_OBJECTS}). Run BEGIN DBMS_UTILITY.COMPILE_SCHEMA(USER, compile_all => FALSE); END; from the worksheet instead.`,
    });
  }

  if (!acknowledged(req)) {
    const breakdown = breakdownText(compileBreakdown(targets));
    const tail =
      "Compiling takes a library-cache lock on each object, so sessions using them wait, and objects that depend on the ones being compiled can go INVALID until they are recompiled too. Nothing is dropped and no data changes.";
    if (ref.scope === "object") {
      const stmts = targets.map((t) => oraCompileStmt(t.name, t.type, true));
      return confirmRequired(res, describeOperation({
        level: "write",
        verb: "COMPILE",
        target: targets[0].name,
        title: targets.length > 1 ? `Compile ${targets[0].name} (spec and body)?` : `Compile ${targets[0].type} ${targets[0].name}?`,
        body: `${stmts.join(" and ")} will run against "${c.name}". The stored source is not changed — this only recompiles what is already in the database. ${tail}`,
        confirmLabel: "Compile",
      }));
    }
    // Packages and types are two objects wearing one name in the tree; the dialog is where
    // that gets corrected, because it decides what the user is actually approving.
    const bodies = targets.filter((t) => t.type.endsWith(" BODY")).length;
    const bodyNote = bodies ? ` Spec and body are separate objects — ${bodies === 1 ? "one of these is a body" : `${bodies} of these are bodies`}.` : "";
    return confirmRequired(res, describeOperation({
      level: "write",
      verb: "COMPILE",
      target: scopeLabel,
      title: `Compile ${targets.length} invalid object(s) in ${scopeLabel}?`,
      body: `ALTER … COMPILE will run against ${targets.length} invalid object(s) in ${scopeLabel} on "${c.name}" (${breakdown}), in dependency order and up to ${COMPILE_MAX_PASSES} passes.${bodyNote} ${tail}`,
      confirmLabel: `Compile ${targets.length} object(s)`,
      danger: ref.scope === "schema",
    }));
  }

  try {
    res.json(await oraCompileInvalid(c, ref));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

// One server coordinates all browsers and saved connections to the same endpoint/schema.
const packageCollaboration = new PackageCollaboration();
const packageKey = (c: LiveConnection, name: string) => JSON.stringify([oraConnectString(c), c.user, name]);
app.post("/api/connections/:id/package-presence", requireSchemaMetadataAccess, (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection." });
  const { name, editorId, editing, part, leave } = req.body ?? {};
  if (typeof name !== "string" || !name || name.length > 128 || typeof editorId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(editorId) || !["spec", "body"].includes(part)) {
    return res.status(400).json({ error: "Invalid package editor presence." });
  }
  const key = packageKey(c, name);
  const owner = worksheetOwner(req);
  res.setHeader("Cache-Control", "no-store");
  if (leave === true) { packageCollaboration.leave(key, editorId, owner); return res.json({ peers: [] }); }
  try {
    const displayName = res.locals.userName ?? res.locals.userEmail ?? "Shared local session";
    const peers = packageCollaboration.heartbeat(key, editorId, owner, displayName, editing === true && FULL_ACCESS_ROLES.includes(res.locals.role as Role) && !c.readOnly, part, Date.now(), res.locals.userEmail ?? null);
    res.json({ peers });
  } catch (e) { res.status(409).json({ error: errMsg(e) }); }
});

app.post("/api/connections/:id/resolve-object", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const { parts, scopeOwner = "", transactionId, routine = false, scopePackage = "", objectType = "" } = req.body ?? {};
  const validName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 3 || !parts.every(validName) ||
      (scopeOwner !== "" && !validName(scopeOwner)) || (scopePackage !== "" && !validName(scopePackage)) ||
      (objectType !== "" && !validName(objectType)) ||
      typeof routine !== "boolean" || (transactionId !== undefined && typeof transactionId !== "string")) {
    return res.status(400).json({ error: "Invalid object reference." });
  }
  const resolve = (conn: oracledb.Connection) => routine
    ? resolveRoutineReference(conn, parts, scopeOwner, scopePackage) : resolveObjectReference(conn, parts, scopeOwner, objectType);
  try {
    if (transactionId) {
      res.json(await worksheetSessions.use(transactionId, worksheetOwner(req), c.id, resolve));
    } else {
      const conn = await getOraConn(c);
      try { res.json(await resolve(conn)); }
      finally { await conn.close(); }
    }
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Real source/DDL of one object, for the Object Editor: ?name= */
app.get("/api/connections/:id/source", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing object name (?name=...)" });
  // ?type= disambiguates two objects whose names differ only in case (a lowercase
  // synonym next to an uppercase view, as 23ai duality views produce)
  const type = String(req.query.type ?? "").trim() || undefined;
  try {
    if (req.query.owner !== undefined) {
      const owner = String(req.query.owner);
      if (!owner || owner.length > 128 || !type || type.length > 128) return res.status(400).json({ error: "Owner and object type are required for schema object source." });
      const conn = await getOraConn(c);
      try { res.json(await ownedObjectSource(conn, owner, String(req.query.name), type)); }
      finally { await conn.close(); }
      return;
    }
    res.json(await oraObjectSource(c, name, type));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/* ---------------- Routine runner (Oracle): run procedures/functions with typed binds ----------------
 * SQL Developer-style "Run": the signature comes from user_arguments, values are BOUND
 * (never concatenated — identifiers come from the dictionary, values from the client),
 * DBMS_OUTPUT is captured on the same session, and REF CURSOR outputs are fetched as grids.
 */

type RoutineBindKind = "number" | "string" | "date" | "boolean" | "cursor";

/** user_arguments data types we can bind directly. Anything else (records, PL/SQL tables,
 *  object types, RAW…) is still listed but not runnable — honesty over a wrong guess. */
const ROUTINE_BIND_KINDS: Record<string, RoutineBindKind> = {
  NUMBER: "number", FLOAT: "number", BINARY_INTEGER: "number", PLS_INTEGER: "number",
  BINARY_FLOAT: "number", BINARY_DOUBLE: "number",
  VARCHAR2: "string", CHAR: "string", NVARCHAR2: "string", NCHAR: "string", CLOB: "string",
  DATE: "date", TIMESTAMP: "date",
  "TIMESTAMP WITH TIME ZONE": "date", "TIMESTAMP WITH LOCAL TIME ZONE": "date",
  "PL/SQL BOOLEAN": "boolean", BOOLEAN: "boolean",
  "REF CURSOR": "cursor",
};

interface RoutineParam {
  name: string;
  position: number;
  dataType: string;
  direction: "IN" | "OUT" | "IN/OUT";
  hasDefault: boolean;
  /** null = we cannot bind this type; the UI disables Run and says why */
  bindKind: RoutineBindKind | null;
  /** how to DECLARE this parameter in a hand-written block (the UI's block generator) */
  declType: string;
}

interface RoutineMember {
  returnFields?: { name: string; dataType: string; bindKind: RoutineBindKind | null }[];
  name: string;
  kind: "PROCEDURE" | "FUNCTION";
  overload: string | null;
  params: RoutineParam[];
  returnType: string | null;
  returnBindKind: RoutineBindKind | null;
  returnDeclType: string | null;
}

/** A type a local variable can actually be declared as, for the editable PL/SQL block.
 *  Scalars keep their dictionary name (with the length PL/SQL requires); composite,
 *  object and collection types are rebuilt from type_owner.type_name.type_subname —
 *  which is exactly what makes a record/collection parameter runnable by hand. */
function routineDeclType(
  dt: string | null,
  owner: string | null,
  typeName: string | null,
  subName: string | null,
  schema: string
): string {
  const named = () =>
    [owner && owner.toUpperCase() !== schema.toUpperCase() ? owner : null, typeName, subName].filter(Boolean).join(".");
  if (!dt) return typeName ? named() : "VARCHAR2(32767)";
  if (dt === "REF CURSOR") return "SYS_REFCURSOR";
  if (dt === "PL/SQL BOOLEAN" || dt === "BOOLEAN") return "BOOLEAN";
  if (["VARCHAR2", "NVARCHAR2", "CHAR", "NCHAR", "LONG"].includes(dt)) return "VARCHAR2(32767)";
  if (dt === "RAW") return "RAW(32767)";
  // records, collections and object types are only declarable through their own name
  if (!ROUTINE_BIND_KINDS[dt] && typeName) return named();
  return dt;
}

interface RoutineMeta {
  name: string;
  type: "PROCEDURE" | "FUNCTION" | "PACKAGE";
  members: RoutineMember[];
  error?: string;
}

async function oraRoutineMeta(c: LiveConnection, rawName: string): Promise<RoutineMeta> {
  const conn = await getOraConn(c);
  try {
    // case-sensitive first (quoted lowercase objects are real), same as oraObjectSource
    const hits = await oraRows(
      conn,
      `SELECT object_name, object_type FROM user_objects
       WHERE object_name IN (:nexact, :nupper)
         AND object_type IN ('PROCEDURE','FUNCTION','PACKAGE')
       ORDER BY CASE WHEN object_name = :nexact2 THEN 0 ELSE 1 END`,
      { nexact: rawName, nupper: rawName.toUpperCase(), nexact2: rawName }
    );
    if (!hits.length) {
      return { name: rawName, type: "PROCEDURE", members: [], error: `${rawName} is not a procedure, function or package in this schema.` };
    }
    const name = String(hits[0].OBJECT_NAME);
    const type = String(hits[0].OBJECT_TYPE) as RoutineMeta["type"];
    const isPkg = type === "PACKAGE";

    // data_level 0 = the argument itself (higher levels describe record/collection internals)
    const argRows = await oraRows(
      conn,
      isPkg
        ? `SELECT object_name, overload, argument_name, position, data_type, type_owner, type_name, type_subname, in_out, defaulted
             FROM user_arguments WHERE package_name = :n AND data_level = 0
            ORDER BY object_name, overload, position, sequence`
        : `SELECT object_name, overload, argument_name, position, data_type, type_owner, type_name, type_subname, in_out, defaulted
             FROM user_arguments WHERE object_name = :n AND package_name IS NULL AND data_level = 0
            ORDER BY overload, position, sequence`,
      { n: name }
    );
    // a zero-argument member has no user_arguments rows on recent versions — user_procedures still lists it
    const memberRows = isPkg
      ? await oraRows(conn, `SELECT procedure_name, overload FROM user_procedures WHERE object_name = :n AND procedure_name IS NOT NULL ORDER BY subprogram_id`, { n: name })
      : [];

    const members = new Map<string, RoutineMember>();
    const ensure = (mName: string, overload: string | null): RoutineMember => {
      const k = `${mName}|${overload ?? ""}`;
      let m = members.get(k);
      if (!m) {
        m = { name: mName, kind: "PROCEDURE", overload, params: [], returnType: null, returnBindKind: null, returnDeclType: null };
        members.set(k, m);
      }
      return m;
    };
    for (const r of memberRows) ensure(String(r.PROCEDURE_NAME), r.OVERLOAD == null ? null : String(r.OVERLOAD));
    for (const r of argRows) {
      const m = ensure(isPkg ? String(r.OBJECT_NAME) : name, r.OVERLOAD == null ? null : String(r.OVERLOAD));
      const dt = r.DATA_TYPE == null ? null : String(r.DATA_TYPE);
      const direction = String(r.IN_OUT ?? "IN").toUpperCase() as RoutineParam["direction"];
      // a cursor can only come OUT of a call through a bind; IN/IN OUT ref cursors stay unsupported
      let bindKind = dt ? ROUTINE_BIND_KINDS[dt] ?? null : null;
      if (bindKind === "cursor" && direction !== "OUT") bindKind = null;
      const str = (v: unknown) => (v == null ? null : String(v));
      // name the composite type in the display (e.g. "OBJECT (T_ADDRESS)") when we can't bind it.
      // TYPE_NAME alone is the *package* for a package-level record, so the subname has to come
      // with it — "PL/SQL RECORD (PKG_INVENTORY_LAB.T_STOCK_LINE)" is what the user must declare.
      const composite = [str(r.TYPE_NAME), str(r.TYPE_SUBNAME)].filter(Boolean).join(".");
      const display = dt && !bindKind && composite ? `${dt} (${composite})` : dt ?? "UNKNOWN";
      const declType = routineDeclType(dt, str(r.TYPE_OWNER), str(r.TYPE_NAME), str(r.TYPE_SUBNAME), c.user);
      if (Number(r.POSITION) === 0) {
        // position 0 = the function's return value
        m.kind = "FUNCTION";
        m.returnType = display;
        m.returnBindKind = dt ? ROUTINE_BIND_KINDS[dt] ?? null : null;
        m.returnDeclType = declType;
        if (dt === 'PL/SQL RECORD' && r.TYPE_SUBNAME && r.TYPE_NAME) {
          const attrs = await oraRows(conn, `SELECT attr_name, attr_type_name, attr_type_package FROM all_plsql_type_attrs
            WHERE owner = :owner AND package_name = :pkg AND type_name = :typ ORDER BY attr_no`,
          { owner: str(r.TYPE_OWNER) ?? c.user, pkg: String(r.TYPE_NAME), typ: String(r.TYPE_SUBNAME) });
          m.returnFields = attrs.map(a => ({ name: String(a.ATTR_NAME), dataType: String(a.ATTR_TYPE_NAME),
            bindKind: a.ATTR_TYPE_PACKAGE ? null : ROUTINE_BIND_KINDS[String(a.ATTR_TYPE_NAME)] ?? null }));
        }
        continue;
      }
      if (r.ARGUMENT_NAME == null && dt == null) continue; // old-style "no arguments" placeholder row
      m.params.push({
        name: String(r.ARGUMENT_NAME ?? `P${r.POSITION}`),
        position: Number(r.POSITION),
        dataType: display,
        direction,
        hasDefault: String(r.DEFAULTED ?? "N") === "Y",
        bindKind,
        declType,
      });
    }
    // standalone routine with zero arguments and zero dictionary rows: synthesize its one member
    if (!isPkg && !members.size) ensure(name, null);
    if (!isPkg && type === "FUNCTION") for (const m of members.values()) m.kind = "FUNCTION";
    return { name, type, members: [...members.values()] };
  } finally {
    await conn.close();
  }
}

interface RoutineArgInput { name: string; value: string | null; useDefault?: boolean }
interface RoutineRunBody {
  name: string;
  member?: string;
  overload?: string | null;
  args: RoutineArgInput[];
  cursorRowLimit: number;
  /** hand-written anonymous block to run instead of the generated call (SQL Developer's
   *  "Run PL/SQL" dialog: the block is editable and IS what executes) */
  block?: string;
}

const ROUTINE_BLOCK_MAX = 64_000;
const ROUTINE_BLOCK_MAX_BINDS = 32;

function readRoutineRunBody(body: unknown): { body: RoutineRunBody } | { error: string } {
  const b = body as Partial<RoutineRunBody> | undefined;
  if (!b || typeof b !== "object") return { error: "Malformed payload — expected a JSON object." };
  if (typeof b.name !== "string" || !b.name.trim()) return { error: "Missing routine name." };
  if (b.member !== undefined && typeof b.member !== "string") return { error: "member must be a string (the package member to run)." };
  if (b.overload !== undefined && b.overload !== null && typeof b.overload !== "string") return { error: "overload must be a string or null." };
  const cursorRowLimit = b.cursorRowLimit === undefined ? ROUTINE_CURSOR_DEFAULT_ROWS : b.cursorRowLimit;
  if (!Number.isInteger(cursorRowLimit) || cursorRowLimit < 1 || cursorRowLimit > ROUTINE_CURSOR_MAX_ROWS) {
    return { error: `cursorRowLimit must be an integer between 1 and ${ROUTINE_CURSOR_MAX_ROWS}.` };
  }
  let block: string | undefined;
  if (b.block !== undefined) {
    if (typeof b.block !== "string") return { error: "block must be a string (the PL/SQL block to run)." };
    block = b.block.replace(/\r\n/g, "\n").trim();
    // a lone trailing slash is SQL*Plus's terminator, not part of the block
    block = block.replace(/\n\s*\/$/, "").trimEnd();
    if (!block) return { error: "block is empty — write a PL/SQL block or omit it to run with the parameter form." };
    if (block.length > ROUTINE_BLOCK_MAX) return { error: `block is too large (${block.length} chars, limit ${ROUTINE_BLOCK_MAX}).` };
    // Anonymous blocks only: DDL routed through here would bypass /query and therefore
    // the automatic code versioning, so CREATE OR REPLACE stays where history is captured.
    if (!/^(declare|begin|<<)/i.test(block))
      return { error: "block must be an anonymous PL/SQL block (DECLARE … BEGIN … END; or BEGIN … END;). Run standalone statements from the worksheet." };
  }
  // args stay mandatory for the parameter form (a missing array is a caller bug worth
  // reporting); a hand-written block carries its values in its own text
  if (!Array.isArray(b.args) && !(block && b.args === undefined))
    return { error: "args must be an array of { name, value, useDefault? }." };
  const args: RoutineArgInput[] = [];
  for (let i = 0; i < (b.args?.length ?? 0); i++) {
    const a = b.args![i] as Partial<RoutineArgInput> | undefined;
    if (!a || typeof a !== "object" || typeof a.name !== "string" || !a.name.trim())
      return { error: `args[${i}] must be { name: string, value: string | null, useDefault?: boolean }.` };
    if (a.value !== undefined && a.value !== null && typeof a.value !== "string")
      return { error: `args[${i}].value must be a string or null (the UI sends every value as text; the server converts by the declared type).` };
    args.push({ name: a.name, value: a.value ?? null, useDefault: a.useDefault === true });
  }
  return { body: { name: b.name.trim(), member: b.member?.trim() || undefined, overload: b.overload ?? null, args, cursorRowLimit, ...(block ? { block } : {}) } };
}

/** Bind placeholders used by a hand-written block, ignoring anything inside string
 *  literals or comments (`'a:b'` and `-- :x` are text, not binds). First spelling wins:
 *  Oracle bind names are case-insensitive, so `:x` and `:X` are one placeholder. */
function plsqlBindNames(src: string): string[] {
  let bare = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] !== "'") j++;
        else if (src[j + 1] === "'") j += 2;
        else break;
      }
      const end = Math.min(j, src.length - 1); // closing quote, or the last char if unterminated
      bare += " ".repeat(end - i + 1);
      i = end;
      continue;
    }
    if (ch === "-" && src[i + 1] === "-") {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      bare += " ".repeat(end - i);
      i = end - 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close === -1 ? src.length : close + 2;
      bare += " ".repeat(end - i);
      i = end - 1;
      continue;
    }
    bare += ch;
  }
  // uppercased: an unquoted bind name is case-insensitive to Oracle, so `:x` and `:X` are
  // one placeholder and the driver normalises the same way
  const names: string[] = [];
  const re = /:\s*([A-Za-z][A-Za-z0-9_$#]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bare))) {
    const up = m[1].toUpperCase();
    if (!names.includes(up)) names.push(up);
  }
  return names;
}

/** "2026-07-24" or "2026-07-24 18:30[:00]" — parsed as local time, matching what a DBA types. */
function parseRoutineDate(s: string): Date | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return isNaN(d.getTime()) ? null : d;
}

/** Convert the UI's text value to the JS value node-oracledb binds for this parameter. */
function routineBindValue(p: RoutineParam, raw: string | null): { val: unknown } | { error: string } {
  if (raw === null) return { val: null };
  switch (p.bindKind) {
    case "number": {
      const n = Number(raw.trim());
      if (raw.trim() === "" || !Number.isFinite(n)) return { error: `${p.name}: "${raw}" is not a valid number.` };
      return { val: n };
    }
    case "date": {
      const d = parseRoutineDate(raw.trim());
      if (!d) return { error: `${p.name}: "${raw}" is not a valid date — use YYYY-MM-DD or YYYY-MM-DD HH:MI:SS.` };
      return { val: d };
    }
    case "boolean": {
      const t = raw.trim().toLowerCase();
      if (["true", "t", "y", "yes", "1"].includes(t)) return { val: true };
      if (["false", "f", "n", "no", "0"].includes(t)) return { val: false };
      return { error: `${p.name}: "${raw}" is not a boolean — use true or false.` };
    }
    default:
      return { val: raw }; // string kinds bind as-is
  }
}

const oraBindType = (k: RoutineBindKind) =>
  k === "number" ? oracledb.NUMBER
  : k === "date" ? oracledb.DATE
  : k === "boolean" ? oracledb.DB_TYPE_BOOLEAN
  : k === "cursor" ? oracledb.CURSOR
  : oracledb.STRING;

/** Quoted identifiers cannot contain a double quote, so stripping is safe (belt & braces). */
const oraQuotedIdent = (name: string) => `"${String(name).replace(/"/g, "")}"`;

interface RoutineRunResult {
  ok: boolean;
  durationMs: number;
  /** the anonymous block that ran — shown in the UI so what executed is never a mystery */
  block: string;
  /** which path produced it: the parameter form's typed binds, or the user's own block */
  source: "form" | "block";
  member: string;
  returnValue?: string | number | null;
  outParams: { name: string; dataType: string; value: string | number | null }[];
  cursors: RoutineCursor[];
  dbmsOutput: string[];
  dbmsOutputTruncated?: boolean;
  error: { message: string; code: string; helpUrl?: string } | null;
}

function routineExecError(e: unknown, host: string): NonNullable<RoutineRunResult["error"]> {
  const err = e as { errorNum?: number };
  const code = err.errorNum ? `ORA-${String(err.errorNum).padStart(5, "0")}` : "PLS-ERROR";
  const { message, helpUrl } = splitHelpUrl(withNetworkHint(errMsg(e), host));
  return { message, code, ...(helpUrl ? { helpUrl } : {}) };
}

/** PL/SQL BOOLEAN comes back as a JS boolean; everything else goes through the grid mapper. */
const plainBindValue = (v: unknown): string | number | null => (typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : mapVal(v));

const formatNames = (items: string[], limit = 12) =>
  items.length <= limit ? items.join(", ") : `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;

async function oraRoutineRun(
  c: LiveConnection,
  meta: RoutineMeta,
  member: RoutineMember,
  args: RoutineArgInput[],
  cursorRowLimit: number
): Promise<RoutineRunResult | { error: string }> {
  const isPkg = meta.type === "PACKAGE";
  const qname = isPkg ? `${oraQuotedIdent(meta.name)}.${oraQuotedIdent(member.name)}` : oraQuotedIdent(meta.name);
  const byName = new Map(args.map((a) => [a.name.toUpperCase(), a]));

  // Named notation throughout: parameters left to their declared DEFAULT are simply
  // omitted from the call, and typed binds let Oracle resolve overloads.
  const binds: Record<string, unknown> = {};
  const callArgs: string[] = [];
  const outOrder: { key: string; p: RoutineParam }[] = [];
  let bi = 0;
  for (const p of member.params) {
    const a = byName.get(p.name.toUpperCase());
    if ((a?.useDefault === true || !a) && p.hasDefault) continue; // PL/SQL applies the declared default
    const key = `b${bi++}`;
    callArgs.push(`${oraQuotedIdent(p.name)} => :${key}`);
    const kind = p.bindKind as RoutineBindKind; // validated non-null by the route
    const type = oraBindType(kind);
    const sized = kind === "string" ? { maxSize: 32767 } : {};
    if (p.direction === "IN") {
      const v = routineBindValue(p, a?.value ?? null);
      if ("error" in v) return { error: v.error };
      binds[key] = { dir: oracledb.BIND_IN, type, val: v.val };
    } else if (p.direction === "OUT") {
      binds[key] = { dir: oracledb.BIND_OUT, type, ...sized };
      outOrder.push({ key, p });
    } else {
      const v = routineBindValue(p, a?.value ?? null);
      if ("error" in v) return { error: v.error };
      binds[key] = { dir: oracledb.BIND_INOUT, type, val: v.val, ...sized };
      outOrder.push({ key, p });
    }
  }
  if (member.kind === "FUNCTION") {
    const rk = member.returnBindKind as RoutineBindKind;
    binds.ret = { dir: oracledb.BIND_OUT, type: oraBindType(rk), ...(rk === "string" ? { maxSize: 32767 } : {}) };
  }

  const call = `${qname}${callArgs.length ? `(${callArgs.join(", ")})` : ""}`;
  const block = [
    "BEGIN",
    "  DBMS_OUTPUT.ENABLE(NULL);",
    member.kind === "FUNCTION" ? `  :ret := ${call};` : `  ${call};`,
    "END;",
  ].join("\n");

  const conn = await getOraConn(c);
  const started = Date.now();
  try {
    let execErr: RoutineRunResult["error"] = null;
    let outBinds: Record<string, unknown> = {};
    try {
      // autoCommit like every other write path (/query included — the status bar says
      // "Autocommit on"). Without it the connection is released with the transaction open,
      // which rolls back any routine that doesn't COMMIT itself: PLACE_ORDER would hand
      // back a real order_id for a row that no longer exists. Silently discarding work the
      // user explicitly confirmed isn't safer, just untrue.
      const r = await conn.execute(block, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_ARRAY, autoCommit: true });
      outBinds = (r.outBinds ?? {}) as Record<string, unknown>;
    } catch (e) {
      execErr = routineExecError(e, c.host);
      // A failed block leaves no committed work (autoCommit only fires on success), but the
      // connection goes back to the pool — roll back explicitly so nothing dangles on it.
      try { await conn.rollback(); } catch { /* nothing open */ }
    }

    const output = await readDbmsOutput(conn);
    const outParams: RoutineRunResult["outParams"] = [];
    const cursors: RoutineRunResult["cursors"] = [];
    let returnValue: string | number | null | undefined;
    if (!execErr) {
      for (const { key, p } of outOrder) {
        if (p.bindKind === "cursor") await readRoutineCursor(p.name, outBinds[key], cursorRowLimit, cursors, mapVal);
        else outParams.push({ name: p.name, dataType: p.dataType, value: plainBindValue(outBinds[key]) });
      }
      if (member.kind === "FUNCTION") {
        if (member.returnBindKind === "cursor") await readRoutineCursor("RETURN", outBinds.ret, cursorRowLimit, cursors, mapVal);
        else returnValue = plainBindValue(outBinds.ret);
      }
    }

    return {
      ok: !execErr,
      durationMs: Date.now() - started,
      block,
      source: "form",
      member: member.name,
      ...(returnValue !== undefined ? { returnValue } : {}),
      outParams,
      cursors,
      dbmsOutput: output.lines,
      ...(output.truncated ? { dbmsOutputTruncated: true } : {}),
      error: execErr,
    };
  } finally {
    await conn.close();
  }
}

/** Run the user's own anonymous block — SQL Developer's "Run PL/SQL" dialog. The text is
 *  executed verbatim (values live in the block, not in binds), and every `:NAME` placeholder
 *  is an OUT bind typed from the signature when the name matches a parameter. This is what
 *  makes composite parameters runnable: the block declares and builds them itself. */
async function oraRoutineRunBlock(
  c: LiveConnection,
  meta: RoutineMeta,
  member: RoutineMember | null,
  block: string,
  cursorRowLimit: number
): Promise<RoutineRunResult | { error: string }> {
  const names = plsqlBindNames(block);
  if (names.length > ROUTINE_BLOCK_MAX_BINDS) {
    return { error: `The block uses ${names.length} bind placeholders — the limit is ${ROUTINE_BLOCK_MAX_BINDS}.` };
  }
  const paramOf = new Map((member?.params ?? []).map((p) => [p.name.toUpperCase(), p]));
  const binds: Record<string, unknown> = {};
  const outs: { name: string; dataType: string; kind: RoutineBindKind }[] = [];
  for (const n of names) {
    const p = paramOf.get(n);
    let kind: RoutineBindKind = "string";
    let dataType = "VARCHAR2";
    if (p) {
      if (!p.bindKind) {
        return { error: `:${n} is ${p.name} (${p.dataType}), which cannot be carried out of the block through a bind — print it with DBMS_OUTPUT instead.` };
      }
      kind = p.bindKind;
      dataType = p.dataType;
    } else if (member?.kind === "FUNCTION" && member.returnBindKind && (n === "RESULT" || n === "RETURN_VALUE")) {
      kind = member.returnBindKind;
      dataType = member.returnType ?? "";
    } else if (/^DF_RECORD_\d+$/.test(n)) {
      const field = member?.returnFields?.[Number(n.slice('DF_RECORD_'.length)) - 1];
      if (field?.bindKind) { kind = field.bindKind; dataType = field.dataType; }
    }
    binds[n] = { dir: oracledb.BIND_OUT, type: oraBindType(kind), ...(kind === "string" ? { maxSize: 32767 } : {}) };
    outs.push({ name: n, dataType, kind });
  }

  const conn = await getOraConn(c);
  const started = Date.now();
  try {
    // enabled by its own statement so the user's block runs exactly as written
    try { await conn.execute(`BEGIN DBMS_OUTPUT.ENABLE(NULL); END;`); } catch { /* package unavailable */ }
    let execErr: RoutineRunResult["error"] = null;
    let outBinds: Record<string, unknown> = {};
    try {
      const r = await conn.execute(block, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_ARRAY, autoCommit: true });
      outBinds = (r.outBinds ?? {}) as Record<string, unknown>;
    } catch (e) {
      execErr = routineExecError(e, c.host);
      try { await conn.rollback(); } catch { /* nothing open */ }
    }

    const output = await readDbmsOutput(conn);
    const outParams: RoutineRunResult["outParams"] = [];
    const cursors: RoutineRunResult["cursors"] = [];
    if (!execErr) {
      for (const o of outs) {
        if (o.kind === "cursor") await readRoutineCursor(o.name, outBinds[o.name], cursorRowLimit, cursors, mapVal);
        else outParams.push({ name: o.name, dataType: o.dataType, value: plainBindValue(outBinds[o.name]) });
      }
    }

    return {
      ok: !execErr,
      durationMs: Date.now() - started,
      block,
      source: "block",
      member: member?.name ?? meta.name,
      outParams,
      cursors,
      dbmsOutput: output.lines,
      ...(output.truncated ? { dbmsOutputTruncated: true } : {}),
      error: execErr,
    };
  } finally {
    await conn.close();
  }
}

/** Signature of a runnable routine (Oracle): ?name= — packages list their members. */
app.get("/api/connections/:id/routine", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The routine runner currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing routine name (?name=...)" });
  try {
    res.json(await oraRoutineMeta(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Run a procedure/function with bound parameter values, or the caller's own PL/SQL block
 *  (Oracle only). Body: { name, member?, overload?, args: { name, value, useDefault? }[],
 *  block?, cursorRowLimit?, confirm }. `block` runs verbatim and the args are ignored. */
app.post("/api/connections/:id/routine/run", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The routine runner currently supports Oracle connections only." });
  // hard lock, same as /query: a stored routine can write, so a read-only connection never runs one
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — running stored code is blocked, because a routine can modify data. Edit the connection to disable read-only mode." });
  const parsed = readRoutineRunBody(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const body = parsed.body;
  try {
    const meta = await oraRoutineMeta(c, body.name);
    if (meta.error) return res.status(404).json({ error: meta.error });
    // a package has no callable body of its own — say which members exist rather than
    // reporting that the package "is not a member of" itself
    if (meta.type === "PACKAGE" && !body.member && !body.block) {
      return res.status(400).json({
        error: `${meta.name} is a package — name the member to run in "member"${meta.members.length ? ` (${formatNames(meta.members.map((m) => m.name))})` : ""}.`,
      });
    }
    const member = meta.members.find(
      (m) => (meta.type === "PACKAGE" ? m.name === (body.member ?? "") : true) && (m.overload ?? null) === (body.overload ?? null)
    );
    // A hand-written block calls whatever it wants; the member is only used to type its
    // `:NAME` binds, so an unknown one is not an error there — every bind falls back to text.
    if (!member && !body.block) {
      return res.status(404).json({ error: `${body.member ?? body.name} is not a member of ${meta.name}${body.overload ? ` (overload ${body.overload})` : ""}.` });
    }
    const target = meta.type === "PACKAGE" && member ? `${meta.name}.${member.name}` : meta.name;

    if (body.block) {
      const cls = classifyStatement(body.block);
      if (!acknowledged(req)) {
        return confirmRequired(res, describeOperation({
          level: cls.level === "destructive" ? "destructive" : "write",
          verb: "EXECUTE",
          target,
          title: `Run this PL/SQL block on "${c.name}"?`,
          body: `The block runs exactly as you wrote it against "${c.name}"${cls.level === "destructive" ? `, and it contains a ${cls.verb} statement` : ""}. It executes everything it contains — calls to ${target}, DML, loops — and commits when it completes.`,
          confirmLabel: "Run block",
        }));
      }
      const outBlock = await oraRoutineRunBlock(c, meta, member ?? null, body.block, body.cursorRowLimit);
      if ("error" in outBlock && !("ok" in outBlock)) return res.status(400).json({ error: outBlock.error });
      return res.json(outBlock);
    }
    if (!member) return res.status(404).json({ error: `${body.member ?? body.name} is not a member of ${meta.name}.` });
    // params we cannot bind (records, collections, object types) make the call unrunnable here
    const argOf = new Map(body.args.map((a) => [a.name.toUpperCase(), a]));
    const unsupported = member.params.filter((p) => {
      const a = argOf.get(p.name.toUpperCase());
      const skipped = (a?.useDefault === true || !a) && p.hasDefault;
      return !skipped && !p.bindKind;
    });
    if (unsupported.length) {
      return res.status(400).json({
        error: `Cannot bind ${unsupported.map((p) => `${p.name} (${p.dataType})`).join(", ")} — composite/unsupported types need a hand-written PL/SQL block that declares and builds the value (send it as "block", or use the Run tab's PL/SQL block editor).`,
      });
    }
    if (member.kind === "FUNCTION" && !member.returnBindKind) {
      return res.status(400).json({ error: `The return type ${member.returnType ?? "(unknown)"} cannot be bound — run this function from a hand-written PL/SQL block instead.` });
    }
    // A required IN parameter that simply isn't in `args` used to bind as NULL, and the
    // routine then failed somewhere deep inside — an ORA-01403 from a SELECT INTO tells
    // the caller nothing about the missing argument. Passing NULL has to be explicit.
    const missing = member.params.filter(
      (p) => p.direction !== "OUT" && !p.hasDefault && !argOf.has(p.name.toUpperCase())
    );
    if (missing.length) {
      return res.status(400).json({
        error: `Missing value for ${missing.map((p) => `${p.name} (${p.dataType})`).join(", ")} — ${missing.length === 1 ? "it has" : "they have"} no declared default. Send \`value: null\` explicitly to pass NULL.`,
      });
    }
    if (!acknowledged(req)) {
      return confirmRequired(res, describeOperation({
        level: "write",
        verb: "EXECUTE",
        target,
        title: `Run ${member.kind} ${target}?`,
        body: `This executes live code on "${c.name}". A stored ${member.kind.toLowerCase()} can modify data or schema — review the parameter values before running.`,
        confirmLabel: "Run",
      }));
    }
    const out = await oraRoutineRun(c, meta, member, body.args, body.cursorRowLimit);
    if ("error" in out && !("ok" in out)) return res.status(400).json({ error: out.error });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Lightweight dictionary metadata for the Data Browser. */
app.get("/api/connections/:id/table/properties", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "Object properties are available for Oracle connections only." });
  const name = String(req.query.name ?? "");
  if (!name) return res.status(400).json({ error: "Missing object name (?name=...)" });
  try {
    const conn = await getOraConn(c);
    try {
      const rows = await oraRows(conn,
        `SELECT ${OBJECT_PROPERTIES_COLUMNS}
         FROM user_objects o
         WHERE o.object_name = :n AND o.subobject_name IS NULL
           AND o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')
         ORDER BY CASE WHEN o.object_type = 'MATERIALIZED VIEW' THEN 0 ELSE 1 END`,
        { n: name },
      );
      res.json(rows.length ? await withObjectDetails(conn, name, mapObjectProperties(rows[0])) : null);
    } finally {
      await conn.close();
    }
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Live table metadata for the Table Designer: ?name= (Oracle only). */
app.get("/api/connections/:id/table", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing table name (?name=...)" });
  try {
    res.json(await oraTableMeta(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Apply Table Designer DDL: body { statements: string[] }. Runs in order, stops at the first error (Oracle only). */
app.post("/api/connections/:id/table/apply", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — schema changes are blocked. Edit the connection to disable read-only mode." });
  const statements = Array.isArray(req.body?.statements) ? (req.body.statements as unknown[]).map((s) => String(s)) : [];
  if (!statements.length) return res.status(400).json({ error: "No statements to apply." });
  // each statement must be a single allowed DDL — reject embedded semicolons (no compound/chained statements)
  const bad = statements.find((s) => {
    const t = s.trim();
    if (!t) return false;
    return !TABLE_DDL_ALLOWED.test(t) || t.replace(/;\s*$/, "").includes(";");
  });
  if (bad) return res.status(400).json({ error: `Statement not allowed through the Table Designer: ${bad.trim().slice(0, 60)}…` });
  if (!acknowledged(req)) {
    const cls = classifyBatch(statements);
    return confirmRequired(res, describeOperation({
      level: cls.level === "read" ? "write" : cls.level,
      verb: cls.verb,
      target: cls.target,
      title: `Apply ${statements.length} DDL statement(s)?`,
      body: `${statements.length} statement(s) will run against "${c.name}", starting with ${cls.verb}${cls.target ? ` on ${cls.target}` : ""}. Structural changes may lock the table${cls.level === "destructive" ? " and dropped objects or columns cannot be recovered" : ""}.`,
      confirmLabel: "Apply changes",
      danger: cls.level === "destructive",
    }));
  }
  try {
    res.json(await oraApplyTableDdl(c, statements, req.body?.continueOnError === true));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/**
 * Rows of one table plus the ROWID of each — what the Data Browser's edit mode reads.
 * A read, so every role that may browse table data may call it; writing them back is the
 * POST below, which is Administrator/Developer only.
 */
app.get("/api/connections/:id/table/rows", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "Editing rows currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing table name (?name=...)" });
  const limit = Number(req.query.limit) || MAX_ROWS;
  try {
    const token = req.headers['x-dataforge-transaction'];
    const out = token
      ? await worksheetSessions.use(String(token), worksheetOwner(req), c.id, conn => oraTableRows(c, name, limit, conn))
      : await oraTableRows(c, name, limit);
    res.json({ ...out, manualTransaction: !!token });
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Insert / update / delete one row: body { table, action, rowId?, values? } (Oracle only). */
app.post("/api/connections/:id/table/rows", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "Editing rows currently supports Oracle connections only." });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — row changes are blocked. Edit the connection to disable read-only mode." });
  const action = String(req.body?.action ?? "");
  if (action !== "insert" && action !== "update" && action !== "delete") {
    return res.status(400).json({ error: `Unknown row action "${action}" — expected insert, update or delete.` });
  }
  const table = String(req.body?.table ?? "").trim();
  if (!table) return res.status(400).json({ error: "Missing `table`." });
  const values = req.body?.values;
  if (action !== "delete" && (!values || typeof values !== "object" || Array.isArray(values))) {
    return res.status(400).json({ error: "`values` must be an object of column name → value." });
  }
  const original = req.body?.original;
  if (original != null && (typeof original !== "object" || Array.isArray(original))) {
    return res.status(400).json({ error: "`original` must be an object of column name → value." });
  }
  // same default-deny as every other write: nothing runs until the caller acknowledges it
  if (!acknowledged(req)) {
    const changed = action === "delete" ? [] : Object.keys(values as Record<string, unknown>);
    return confirmRequired(res, describeOperation({
      level: action === "delete" ? "destructive" : "write",
      verb: action.toUpperCase(),
      target: table,
      title: action === "delete" ? `Delete this row from ${table}?` : action === "insert" ? `Insert a row into ${table}?` : `Save this row in ${table}?`,
      body: req.body?.transactionId
        ? `Apply this ${action} to ${table} on "${c.name}"? It remains pending until you commit or roll back the shared worksheet/table transaction.`
        :
        action === "delete"
          ? `The row is removed from ${table} on "${c.name}" and committed straight away — there is no undo.`
          : action === "insert"
            ? `A new row is written to ${table} on "${c.name}" and committed straight away.`
            : `${changed.length === 1 ? "1 column" : `${changed.length} columns`} (${changed.join(", ")}) ${changed.length === 1 ? "is" : "are"} overwritten on this row of ${table} on "${c.name}", committed straight away.`,
      confirmLabel: action === "delete" ? "Delete row" : action === "insert" ? "Insert row" : "Save row",
      danger: action === "delete",
    }));
  }
  try {
    const body: RowChangeBody = {
      table,
      action,
      rowId: req.body?.rowId == null ? undefined : String(req.body.rowId),
      values: values as Record<string, string | number | null> | undefined,
      original: (original ?? undefined) as Record<string, string | number | null> | undefined,
    };
    const token = req.body?.transactionId;
    const out = token
      ? await worksheetSessions.use(String(token), worksheetOwner(req), c.id, conn => oraRowChange(c, body, conn))
      : await oraRowChange(c, body);
    if ("error" in out) return res.status(400).json({ error: out.error });
    res.json(out);
  } catch (e) {
    // an ORA-nnnnn here is Oracle rejecting the values that were submitted (NOT NULL, a check
    // or FK constraint, value too large) — that is a bad request, not a backend fault, and the
    // grid should show it next to the row rather than as a server error
    const status = (e as { errorNum?: number }).errorNum ? 400 : 500;
    res.status(status).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Table + column + index statistics for the Statistics tab: ?name= (Oracle only). */
app.get("/api/connections/:id/table/stats", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing table name (?name=...)" });
  try {
    res.json(await oraTableStats(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** DBMS_STATS action: body { name, action: "gather"|"delete"|"lock"|"unlock" } (Oracle only). */
app.post("/api/connections/:id/table/stats", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — gathering/deleting/locking statistics is blocked." });
  const name = String(req.body?.name ?? "").trim();
  const action = String(req.body?.action ?? "").trim() as StatsAction;
  if (!name) return res.status(400).json({ error: "Missing table name." });
  if (!["gather", "delete", "lock", "unlock"].includes(action)) return res.status(400).json({ error: `Unknown statistics action: ${action || "(empty)"}` });
  if (!acknowledged(req)) {
    const destructive = action === "delete";
    return confirmRequired(res, describeOperation({
      level: destructive ? "destructive" : "write",
      verb: `STATS ${action.toUpperCase()}`,
      target: name.toUpperCase(),
      title: `${action === "gather" ? "Gather" : action === "delete" ? "Delete" : action === "lock" ? "Lock" : "Unlock"} statistics on ${name.toUpperCase()}?`,
      body:
        action === "delete"
          ? `Deleting statistics on ${name.toUpperCase()} ("${c.name}") leaves the optimizer without data for this table until they are gathered again — plans can degrade immediately.`
          : `DBMS_STATS ${action} runs against ${name.toUpperCase()} on "${c.name}". Gathering reads the table and rewrites the dictionary statistics, which can change execution plans.`,
      confirmLabel: `${action.charAt(0).toUpperCase()}${action.slice(1)} statistics`,
    }));
  }
  try {
    await oraTableStatsAction(c, name, action);
    res.json({ ok: true, action });
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Table + index segment sizes, storage attributes, and available tablespaces: ?name= (Oracle only). */
app.get("/api/connections/:id/table/storage", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing table name (?name=...)" });
  try {
    res.json(await oraTableStorage(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Storage maintenance action: body { name, action, tablespace?, compression?, on?, index? } (Oracle only). */
app.post("/api/connections/:id/table/storage", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — storage changes are blocked." });
  const name = String(req.body?.name ?? "").trim();
  const action = String(req.body?.action ?? "").trim() as StorageAction;
  if (!name) return res.status(400).json({ error: "Missing table name." });
  if (!["move", "shrink", "logging", "rebuildIndexes", "rebuildIndex"].includes(action))
    return res.status(400).json({ error: `Unknown storage action: ${action || "(empty)"}` });
  const rawComp = String(req.body?.compression ?? "KEEP").toUpperCase();
  const compression = (["KEEP", "NONE", "BASIC", "ADVANCED"].includes(rawComp) ? rawComp : "KEEP") as StorageCompression;
  const params: StorageParams = {
    tablespace: req.body?.tablespace ? String(req.body.tablespace) : undefined,
    compression,
    on: typeof req.body?.on === "boolean" ? req.body.on : undefined,
    index: req.body?.index ? String(req.body.index) : undefined,
  };
  if (!acknowledged(req)) {
    const heavy = action === "move" || action === "shrink";
    return confirmRequired(res, describeOperation({
      level: "write",
      verb: `STORAGE ${action.toUpperCase()}`,
      target: name.toUpperCase(),
      title: `Run ${action} on ${name.toUpperCase()}?`,
      body:
        action === "move"
          ? `ALTER TABLE ${name.toUpperCase()} MOVE rewrites the whole segment on "${c.name}". The table is locked for the duration and every index on it becomes UNUSABLE until rebuilt.`
        : action === "shrink"
          ? `Shrinking ${name.toUpperCase()} on "${c.name}" reorganises rows in place and holds locks while it runs.`
        : action === "logging"
          ? `Switching ${name.toUpperCase()} to ${params.on ? "LOGGING" : "NOLOGGING"} on "${c.name}" changes redo generation — NOLOGGING data is not recoverable from archive logs.`
          : `Rebuilding index(es) on ${name.toUpperCase()} ("${c.name}") reads and rewrites the index segments; the table stays available but the operation is I/O heavy.`,
      confirmLabel: `Run ${action}`,
      danger: heavy,
    }));
  }
  try {
    const out = await oraTableStorageAction(c, name, action, params);
    res.json({ ok: true, action, ...out });
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Read-only optimization findings for one table: ?name= (Oracle only). */
app.get("/api/connections/:id/table/advisor", requireSchemaMetadataAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  const name = String(req.query.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "Missing table name (?name=...)" });
  try {
    res.json(await oraTableAdvisor(c, name));
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** One-click maintenance: body { name, action } (Oracle only). */
app.post("/api/connections/:id/table/maintenance", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  if (c.engine !== "oracle") return res.status(400).json({ error: "The Table Designer currently supports Oracle connections only." });
  if (c.readOnly) return res.status(400).json({ error: "This connection is read-only — maintenance actions are blocked." });
  const name = String(req.body?.name ?? "").trim();
  const action = String(req.body?.action ?? "").trim() as MaintenanceAction;
  if (!name) return res.status(400).json({ error: "Missing table name." });
  if (!["gatherStats", "rebuildIndexes", "reorg", "shrink", "analyze", "validateConstraints"].includes(action))
    return res.status(400).json({ error: `Unknown maintenance action: ${action || "(empty)"}` });
  if (!acknowledged(req)) {
    const heavy = action === "reorg" || action === "shrink";
    return confirmRequired(res, describeOperation({
      level: "write",
      verb: `MAINTENANCE ${action.toUpperCase()}`,
      target: name.toUpperCase(),
      title: `Run ${action} on ${name.toUpperCase()}?`,
      body: `Maintenance "${action}" runs against ${name.toUpperCase()} on "${c.name}".${heavy ? " It rewrites the segment and locks the table while it runs." : " It reads the table and updates dictionary information."}`,
      confirmLabel: `Run ${action}`,
      danger: heavy,
    }));
  }
  try {
    const out = await oraTableMaintenance(c, name, action);
    res.json({ ok: true, action, ...out });
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

/** Versioned code objects for this connection (summaries). */
app.get("/api/connections/:id/versions", requireFullAccess, (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  res.json(listVersionedObjects(c));
});

/** Full version history (with sources) for one object: ?name=&type= */
app.get("/api/connections/:id/versions/object", requireFullAccess, (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const name = String(req.query.name ?? "").trim();
  const type = String(req.query.type ?? "").trim().toUpperCase();
  if (!name || !type) return res.status(400).json({ error: "Missing ?name= or ?type=" });
  const vf = readJsonFile<VersionFile | null>(versionFilePath(connKey(c), type, name), null);
  if (!vf) return res.status(404).json({ error: `No versions recorded for ${type} ${name}` });
  res.json(vf);
});

/** Change log for this connection (newest first). */
app.get("/api/connections/:id/changelog", requireFullAccess, (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const key = connKey(c);
  const log = readJsonFile<ChangeLogEntry[]>(CHANGELOG_FILE, []);
  res.json({ connKey: key, entries: log.filter((e) => e.connKey === key).reverse() });
});

/** Full captured output for one DBMS_SCHEDULER run. Read-only by design. */
app.get("/api/connections/:id/job-runs/:logId/output", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const logId = Number(req.params.logId);
  if (!Number.isSafeInteger(logId) || logId < 0) return res.status(400).json({ error: "Invalid scheduler run ID" });
  try {
    const output = await oraJobRunOutput(c, logId);
    if (!output) return res.status(404).json({ error: "Scheduler run no longer exists" });
    res.json(output);
  } catch (e) {
    res.status(500).json({ error: withNetworkHint(errMsg(e), c.host) });
  }
});

function worksheetOwner(req: express.Request): string {
  return createHash('sha256').update(req.headers.authorization ?? '').digest('hex');
}

app.post("/api/connections/:id/worksheet-session", requireFullAccess, async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: 'Unknown connection' });
  if (c.readOnly) return res.status(403).json({ error: 'This connection is read-only.' });
  try {
    const transactionId = await worksheetSessions.create(worksheetOwner(req), c.id, async () => setOraSessionModule(await oracledb.getConnection({
      user: c.user, password: c.password, connectString: oraConnectString(c),
      ...oraWalletOptions(c), privilege: oraPrivilege(c), connectTimeout: 8,
    })));
    res.json({ transactionId });
  } catch (e) { res.status(400).json({ error: errMsg(e) }); }
});

app.post("/api/connections/:id/query", async (req, res) => {
  const c = registry.get(routeId(req));
  if (!c) return res.status(404).json({ error: "Unknown connection (backend may have restarted — recreate it)" });
  const sql = String(req.body?.sql ?? "").trim();
  const started = Date.now();
  if (!sql) {
    return res.json({
      columns: [], rows: [], durationMs: 0, rowsReturned: 0,
      error: { message: "Nothing to execute — the worksheet is empty.", line: 1, code: "DF-0001" },
    });
  }
  const denial = roleQueryDenial(res.locals.role as Role, sql);
  if (denial) {
    return res.json({
      columns: [], rows: [], durationMs: 0, rowsReturned: 0,
      error: { message: denial, line: 1, code: "ROLE-DENIED" },
    });
  }
  if (c.readOnly && !isReadStatement(sql)) {
    return res.json({
      columns: [], rows: [], durationMs: 0, rowsReturned: 0,
      error: {
        message: `This connection is read-only — only SELECT / WITH / SHOW / DESCRIBE / EXPLAIN statements are allowed. Edit the connection to disable read-only mode if you need to make changes.`,
        line: 1,
        code: "READ-ONLY",
      },
    });
  }
  // default-deny: a write only runs when the caller explicitly acknowledged this statement.
  // /query keeps the 200-with-embedded-error convention; `confirmation` drives the UI dialog.
  const cls = classifyStatement(sql);
  if (cls.level !== "read" && !acknowledged(req)) {
    const confirmation = describeStatement(cls, c.name);
    return res.json({
      columns: [], rows: [], durationMs: 0, rowsReturned: 0,
      error: { message: confirmation.body, line: 1, code: "CONFIRM-REQUIRED" },
      confirmation,
    });
  }
  const queryAudit = cls.level === "read" ? null : { id: randomBytes(16).toString("hex"), connection: connKey(c), connectionName: c.name, actor: res.locals.userEmail ?? res.locals.userName ?? res.locals.role, databaseUser: c.user, action: cls.verb, target: cls.target, source: "worksheet", sqlHash: createHash("sha256").update(sql).digest("hex") };
  if (queryAudit) {
    try { appendDbaAudit(DBA_AUDIT_FILE, { ...queryAudit, outcome: "attempt" }); }
    catch { return res.json({ columns: [], rows: [], durationMs: 0, rowsReturned: 0, error: { message: "Audit log unavailable. No statement was executed.", line: 1, code: "AUDIT-UNAVAILABLE" } }); }
  }
  let querySucceeded = false;
  let releasePackage: (() => void) | undefined;
  let packageSource: string | null | undefined;
  try {
    const change = detectCodeChange(c.engine, sql);
    const guard = req.body?.packageGuard;
    if (guard && (!change || !change.type.startsWith("PACKAGE") || change.action !== "CREATE" || change.name !== guard.name || change.type !== guard.type || (change.schema !== undefined && change.schema !== c.user))) {
      throw new Error("The edited statement must replace the package and part originally opened. Your edits are preserved.");
    }
    if (change?.type.startsWith("PACKAGE")) {
      releasePackage = packageCollaboration.acquire(packageKey(c, change.name));
      if (guard) {
        const current = await oraObjectSource(c, change.name, "PACKAGE");
        if (current.error || current.systemObject) throw new Error(current.error || "Editing Oracle-maintained packages is blocked.");
        assertPackageUnchanged(guard.expected, change.type === "PACKAGE BODY" ? current.bodySource : current.source);
      }
    }
    const transactionId = req.body?.transactionId;
    const closeTransaction = req.body?.closeTransaction === true;
    if (closeTransaction && !/^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql)) throw new Error('Only COMMIT or ROLLBACK can close a worksheet session.');
    const out = transactionId
      ? await worksheetSessions.use(String(transactionId), worksheetOwner(req), c.id, conn => oraQuery(c, sql, conn), closeTransaction)
      : await oraQuery(c, sql);
    querySucceeded = true;
    if (guard && change) {
      try {
        const saved = await oraObjectSource(c, change.name, "PACKAGE");
        packageSource = (change.type === "PACKAGE BODY" ? saved.bodySource : saved.source) ?? null;
      } catch { packageSource = null; }
    }
    if (queryAudit) appendDbaAudit(DBA_AUDIT_FILE, { ...queryAudit, outcome: "success" });
    // auto-version code objects on success — must never break the query path
    let versioned: VersionedInfo | null = null;
    try {
      versioned = await captureCodeVersion(c, sql);
    } catch (err) {
      console.error("Version capture failed:", err);
    }
    res.json({ ...out, durationMs: Date.now() - started, error: null, versioned, packageSource });
  } catch (e) {
    const err = e as { code?: string; errorNum?: number } & Partial<DbmsOutput>;
    const code = err.errorNum ? `ORA-${String(err.errorNum).padStart(5, "0")}` : err.code ?? "SQL-ERROR";
    if (queryAudit && !querySucceeded) {
      try { appendDbaAudit(DBA_AUDIT_FILE, { ...queryAudit, outcome: "failed-or-unknown", errorCode: code }); }
      catch { console.error(`Audit completion unavailable: ${queryAudit.id}`); }
    }
    if (querySucceeded) return res.json({ columns: [], rows: [], durationMs: Date.now() - started, rowsReturned: 0, error: { message: `Statement succeeded, but audit completion could not be saved. Do not rerun. Audit ID: ${queryAudit?.id}`, line: 1, code: "AUDIT-INCOMPLETE" } });
    const { message, helpUrl } = splitHelpUrl(withNetworkHint(errMsg(e), c.host));
    res.json({
      columns: [], rows: [],
      durationMs: Date.now() - started,
      rowsReturned: 0,
      dbmsOutput: err.dbmsOutput ?? [],
      dbmsOutputTruncated: err.dbmsOutputTruncated,
      error: {
        message,
        line: oraErrorLine(e, sql),
        code,
        ...(helpUrl ? { helpUrl } : {}),
      },
    });
  } finally { releasePackage?.(); }
});

/**
 * Last-resort error handler. Routes wrap their own work in try/catch, but a synchronous
 * throw outside one (a failed fs write, say) would otherwise reach Express's default
 * handler, which puts the stack trace and absolute filesystem paths in the response
 * body whenever NODE_ENV isn't "production" — i.e. all of local development.
 */
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("[unhandled]", err);
  if (res.headersSent) return;
  res.status(500).json({ error: errMsg(err) });
});

// Serve the built frontend when dist/ exists (production container)
const dist = path.resolve(import.meta.dirname, "../dist");
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
}

/**
 * Listen on loopback by default, so nothing is reachable from the network until that is
 * asked for explicitly. Set HOST=0.0.0.0 for trusted-LAN access, which additionally
 * requires DATAFORGE_AUTH_TOKEN and DATAFORGE_ENCRYPTION_KEY (enforced at startup above),
 * or bind a specific interface address when required.
 */
app.listen(PORT, HOST, () => {
  console.log(`Oracle DataForge listening on http://${HOST}:${PORT} (static: ${fs.existsSync(dist) ? "on" : "off"})`);
  // only meaningful once something is actually saved — a fresh install has nothing at risk yet
  if (registry.size) warnIfPlaintextCredentials();
});
