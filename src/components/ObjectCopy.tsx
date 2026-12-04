import SearchInput from "./SearchInput";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  CheckCircle2,
  Database,
  EyeOff,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { useStudio } from "../state/store";
import { useAiContext } from "../state/aiContext";
import type { CopyExisting, CopyKind, ObjectCopyObjectResult, ObjectCopyPlan, ObjectCopyResult } from "../utils/api";
import {
  getObjectCopyRun,
  loadObjectCopyPlan,
  objectCopyKey,
  objectCopyKindSummary,
  selectedCounts,
  setObjectCopyOptions,
  startObjectCopy,
  subscribeObjectCopyRun,
} from "../utils/objectCopyRuns";
import { Badge, Btn, Spinner, inputCls } from "./ui";

const fmtSecs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const fmtNum = (n: number) => n.toLocaleString();

/** An object the user chose never to copy into a given target (e.g. one the target cannot hold). */
interface IgnoredObject {
  name: string;
  /** why — the error it failed with, when it was ignored from a failed copy */
  reason: string;
  at: string;
  /** set when it comes from a statement ignored in Compare tables — the statement it stands for */
  compareSql?: string;
}
type IgnoredByKind = Partial<Record<CopyKind, IgnoredObject[]>>;
const IGNORED_KEY = "dataforge.objectCopy.ignored";

/** Ignore lists are kept per target connection name, then per object type. */
function loadIgnored(): Record<string, IgnoredByKind> {
  try {
    const v = JSON.parse(localStorage.getItem(IGNORED_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Compare tables keeps its own list of ignored statements, per target, under this key. */
const COMPARE_IGNORED_KEY = "dataforge.migration.ignored";
interface CompareIgnored { sql: string; reason: string; at: string }
function loadCompareIgnored(): Record<string, CompareIgnored[]> {
  try {
    const v = JSON.parse(localStorage.getItem(COMPARE_IGNORED_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
/**
 * A CREATE statement ignored in Compare tables is the same decision as ignoring that object
 * here — "this target is not getting that index" — so it counts on this side too.
 */
function fromCompareIgnored(list: CompareIgnored[]): IgnoredByKind {
  const out: IgnoredByKind = {};
  for (const x of list) {
    const m = /^\s*CREATE\s+(?:(?:UNIQUE|BITMAP)\s+)?(INDEX|TABLE|SEQUENCE)\s+("[^"]+"|[A-Za-z0-9_$#]+)/i.exec(x.sql ?? "");
    if (!m) continue;
    const k: CopyKind = m[1].toUpperCase() === "INDEX" ? "indexes" : m[1].toUpperCase() === "TABLE" ? "tables" : "sequences";
    const name = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2].toUpperCase();
    (out[k] ??= []).push({ name, reason: `${x.reason} (ignored in Compare tables)`, at: x.at, compareSql: x.sql });
  }
  return out;
}

/** A whole copy run as plain text — what "Copy log" and "Download log" hand over. */
function copyLogText(r: ObjectCopyResult): string {
  const flat = (t: string) => t.replace(/\s+/g, " ").trim();
  const lines = [
    `# Oracle DataForge object copy log — ${r.label}`,
    `# ${r.sourceSchema} on ${r.sourceName} -> ${r.targetSchema} on ${r.targetName}`,
    `# ${r.created} created, ${r.replaced} replaced, ${r.skipped} skipped, ${r.failed} failed, ${r.invalid} not valid (new), ${r.invalidInOrigin ?? 0} not valid in origin, ${(r.elapsedMs / 1000).toFixed(1)} s${r.timedOut ? " (stopped at the time budget)" : ""}`,
    ...(r.stopped ? [`# STOPPED at ${r.stopped.object}: ${flat(r.stopped.error)}`, `# Fix: ${r.stopped.advice}${r.stopped.fix ? ` ${r.stopped.fix}` : ""}`] : []),
    "",
  ];
  // problems first: they are what the log is opened for
  const rank = (o: ObjectCopyObjectResult) => (o.status === "failed" ? 0 : o.warning ? 1 : o.originInvalid ? 2 : o.status === "skipped" ? 4 : 3);
  for (const o of [...r.objects].sort((a, b) => rank(a) - rank(b))) {
    const tag = o.status === "failed" ? "FAIL   " : o.warning ? "INVALID" : o.originInvalid ? "ORIGIN " : o.status === "skipped" ? "SKIP   " : "OK     ";
    lines.push(`${tag} ${String(o.ms ?? 0).padStart(6)} ms  ${o.name}${o.status === "replaced" ? " (replaced)" : ""}`);
    if (o.error) lines.push(`        ${flat(o.error)}`);
    if (o.internalError) lines.push(`        INTERNAL ERROR (${o.internalError.where}): ${flat(o.internalError.advice)}`);
    if (o.reason) lines.push(`        ${flat(o.reason)}`);
    for (const e of o.compileErrors ?? []) lines.push(`        ${flat(e)}`);
    if (o.warning && !o.compileErrors?.length) lines.push(`        ${flat(o.warning)}`);
    if (o.originInvalid) lines.push(`        Already invalid in ${r.sourceSchema} (origin) — not caused by the copy.`);
    for (const e of o.originErrors ?? []) lines.push(`        ${flat(e)}`);
    if (o.status === "failed" && o.sql) lines.push(...o.sql.split("\n").map((l) => `        | ${l}`));
  }
  for (const f of r.foreignKeys) {
    if (f.status === "created") continue;
    lines.push(`${f.status === "failed" ? "FK FAIL" : "FK SKIP"}           ${f.table}.${f.name}`);
    if (f.error ?? f.reason) lines.push(`        ${flat(f.error ?? f.reason ?? "")}`);
  }
  return lines.join("\n") + "\n";
}

/** The kind a fresh panel opens on — the same default the backend applies. */
const DEFAULT_KIND: CopyKind = "tables";

/**
 * Copy objects of one kind from one Oracle connection into another.
 *
 * The other half of the Migration tab. Schema compare answers "what is different here?" and
 * builds a script for the tables that are; this answers "put these in there", one kind of
 * object at a time, and runs it on the backend. They share the tab's source and target
 * pickers because they are the same question asked at two different sizes, and a user who
 * starts with one regularly wants the other.
 *
 * One kind per run is the shape of the feature rather than a limit of this component: a run
 * reads one listing and reports one kind of outcome, so what it did is legible from the result
 * instead of having to be untangled from it. Nothing about a kind is spelled out here either —
 * the plan the backend answers with describes every kind it knows how to copy, so this renders
 * a list it was given rather than a list it agrees with the backend about.
 */
export default function ObjectCopy({ sourceId, targetId }: { sourceId: string; targetId: string }) {
  const s = useStudio();
  const key = objectCopyKey(sourceId, targetId);

  // the run lives in a module-level map (tabs unmount mid-copy); this mirrors it into React
  const [, force] = useState(0);
  useEffect(() => subscribeObjectCopyRun(key, () => force((n) => n + 1)), [key]);
  const run = getObjectCopyRun(key);
  useAiContext('object-copy', () => ({ database: false, data: { sourceId, targetId, run, note: 'Object copy spans two connections. No AI-triggered deployment or copy.' } }), 20);

  // elapsed counter — the only honest progress signal there is, since nothing streams back
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (run?.status !== "running") return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [run?.status]);

  const plan = run?.plan;
  const kind = run?.kind ?? DEFAULT_KIND;
  const names = run?.names ?? [];
  const existing = run?.existing ?? "skip";
  const preserveTablespace = run?.preserveTablespace ?? false;
  const enableJobs = run?.enableJobs ?? false;
  const result = run?.result;
  const busy = run?.status === "running";
  const loading = run?.status === "loading";

  const reread = useCallback(
    (nextKind?: CopyKind) => {
      const cur = getObjectCopyRun(key);
      void loadObjectCopyPlan(
        key,
        sourceId,
        targetId,
        nextKind ?? cur?.kind ?? DEFAULT_KIND,
        cur?.existing ?? "skip",
        cur?.preserveTablespace ?? false
      );
    },
    [key, sourceId, targetId]
  );

  // the type list's counts come from the breakdown, which covers every kind; the selection's
  // counts come from the picker, and only the second one changes as names are moved across
  const summary = objectCopyKindSummary(plan, kind);
  const { total, conflicts, blocked } = selectedCounts(plan, names);
  const overCap = !!plan && total > plan.cap;

  const copy = useCallback(async () => {
    const pending = await startObjectCopy(key, false);
    if (!pending) {
      const done = getObjectCopyRun(key);
      if (done?.error) s.toast("error", done.error);
      else if (done?.result?.note) s.toast("info", done.result.note);
      return;
    }
    // The server's wording, verbatim: it re-read both dictionaries, classified the operation
    // and counted the objects, so it is the only thing that can say what is about to happen.
    s.askConfirm({
      title: pending.confirmation.title,
      body: pending.confirmation.body,
      confirmLabel: pending.confirmation.confirmLabel,
      danger: pending.confirmation.danger,
      onConfirm: () => {
        void startObjectCopy(key, true).then(() => {
          const done = getObjectCopyRun(key);
          if (done?.error) {
            s.toast("error", done.error);
            return;
          }
          const r = done?.result;
          if (!r) return;
          // the target's catalog just changed — drop the cached tree if it is the open one
          if (targetId === s.activeConnId) s.bumpSchema();
          s.toast(
            r.failed || r.fksFailed || r.invalid ? "warning" : "success",
            `${r.created + r.replaced} ${r.label.toLowerCase()} copied into ${r.targetSchema}` +
              (r.fksCreated ? `, ${r.fksCreated} foreign key(s)` : "") +
              (r.failed ? ` — ${r.failed} failed` : "") +
              // created is not the same as working, and the toast is often all anyone reads
              (r.invalid ? ` — ${r.invalid} not valid yet` : "") +
              (r.fksFailed ? ` — ${r.fksFailed} foreign key(s) not added` : "") +
              ` (${fmtSecs(r.elapsedMs)})`
          );
        });
      },
    });
  }, [key, s, targetId]);

  const blocker = plan ? copyBlocker(plan) : null;

  // ---- objects this target should never be offered again ----
  const [ignoredAll, setIgnoredAll] = useState<Record<string, IgnoredByKind>>(loadIgnored);
  const [showIgnored, setShowIgnored] = useState(false);
  const [showLog, setShowLog] = useState(false);
  /** the object type whose ignored objects are expanded in the type list */
  const [ignoredOpen, setIgnoredOpen] = useState<CopyKind | null>(null);
  const targetKey = plan?.targetName ?? "";
  const [compareTick, setCompareTick] = useState(0);
  const ignoredByKind: IgnoredByKind = useMemo(() => {
    const own = ignoredAll[targetKey] ?? {};
    const derived = fromCompareIgnored(loadCompareIgnored()[targetKey] ?? []);
    const out: IgnoredByKind = { ...own };
    for (const k of Object.keys(derived) as CopyKind[]) {
      const have = new Set((own[k] ?? []).map((x) => x.name));
      out[k] = [...(own[k] ?? []), ...derived[k]!.filter((x) => !have.has(x.name) && have.add(x.name))];
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ignoredAll, targetKey, compareTick]);
  const setIgnoredFor = (k: CopyKind, all_next: IgnoredObject[]) => {
    // entries that came from Compare tables live in its list: un-ignoring one here removes it there
    const keepSql = new Set(all_next.filter((x) => x.compareSql).map((x) => x.compareSql));
    const dropSql = new Set((ignoredByKind[k] ?? []).filter((x) => x.compareSql && !keepSql.has(x.compareSql)).map((x) => x.compareSql));
    if (dropSql.size) {
      const all = loadCompareIgnored();
      all[targetKey] = (all[targetKey] ?? []).filter((x) => !dropSql.has(x.sql));
      if (!all[targetKey].length) delete all[targetKey];
      try {
        localStorage.setItem(COMPARE_IGNORED_KEY, JSON.stringify(all));
        window.dispatchEvent(new Event(COMPARE_IGNORED_KEY));
      } catch { /* session-only if storage is unavailable */ }
      setCompareTick((n) => n + 1);
    }
    const next = all_next.filter((x) => !x.compareSql);
    setIgnoredAll((all) => {
      const forTarget = { ...(all[targetKey] ?? {}), [k]: next };
      if (!next.length) delete forTarget[k];
      const out = { ...all, [targetKey]: forTarget };
      try { localStorage.setItem(IGNORED_KEY, JSON.stringify(out)); } catch { /* session-only if storage is unavailable */ }
      return out;
    });
  };
  const ignoreObjects = (k: CopyKind, items: { name: string; reason: string }[]) => {
    const cur = ignoredByKind[k] ?? [];
    const have = new Set(cur.map((x) => x.name));
    const add = items.filter((x) => !have.has(x.name) && have.add(x.name));
    if (!add.length) return;
    setIgnoredFor(k, [...cur, ...add.map((x) => ({ name: x.name, reason: x.reason.replace(/\s+/g, " ").trim(), at: new Date().toISOString() }))]);
    // an ignored object is not something this run should carry either
    const gone = new Set(add.map((x) => x.name));
    if (k === kind) setObjectCopyOptions(key, { names: names.filter((n) => !gone.has(n)) });
    s.toast("info", `${add.length} object(s) will be ignored for ${targetKey}`);
  };
  /**
   * How many ignored objects of a kind are still owed to the target. Exact for the kind the
   * plan carries objects for; for the others only the saved names are known, so it is capped at
   * what is actually missing.
   */
  const ignoredCount = (k: CopyKind, total: number, inTarget: number) => {
    const list = ignoredByKind[k] ?? [];
    if (!list.length) return 0;
    if (plan && k === plan.kind) {
      const missing = new Set(plan.items.filter((i) => !i.existsInTarget).map((i) => i.name));
      return list.filter((x) => missing.has(x.name)).length;
    }
    return Math.min(list.length, Math.max(0, total - inTarget));
  };
  const ignoredNow = ignoredByKind[kind] ?? [];
  // a freshly read plan selects everything — take the ignored objects back out
  const planStamp = plan ? `${plan.kind}@${plan.checkedAt}` : "";
  useEffect(() => {
    const cur = getObjectCopyRun(key);
    const tn = cur?.plan?.targetName ?? "";
    const k = cur?.kind ?? DEFAULT_KIND;
    const skip = new Set([...(loadIgnored()[tn]?.[k] ?? []), ...(fromCompareIgnored(loadCompareIgnored()[tn] ?? [])[k] ?? [])].map((x) => x.name));
    if (!cur?.plan || !skip.size) return;
    const next = cur.names.filter((n) => !skip.has(n));
    if (next.length !== cur.names.length) setObjectCopyOptions(key, { names: next });
  }, [key, planStamp]);

  return (
    <div className="df-fade">
      <p className="text-[11.5px] text-mute mb-3">
        Recreates the source schema's objects of one type in the target. Pick the type and the objects, and the backend reads
        their DDL from the source and creates them in the target under its own schema name.
      </p>

      <div className="flex items-center gap-2 flex-wrap mb-4">
        <Btn
          variant="outline"
          onClick={() => reread()}
          disabled={loading || busy || sourceId === targetId}
          title={plan ? "Re-read both schemas: refreshes the counts of every object type and the object list" : undefined}
        >
          <RefreshCw size={13} /> {plan ? "Refresh all" : "Read both schemas"}
        </Btn>
        {plan && (
          <span className="text-[11.5px] text-mute">
            <span className="font-mono text-soft">{plan.sourceSchema}</span> on {plan.sourceName} →{" "}
            <span className="font-mono text-soft">{plan.targetSchema}</span> on {plan.targetName}
          </span>
        )}
      </div>

      {run?.error && (
        <div className="border border-err/40 bg-err/8 rounded-lg p-3 text-[12.5px] text-ink mb-4">
          {/* the same field carries both failures, and they are not the same news: without a
              plan nothing was ever attempted, so calling that "copy failed" would report a
              change to the target that never started */}
          <span className="text-err font-semibold">{plan ? "Copy failed:" : "Could not read the schemas:"}</span> {run.error}
        </div>
      )}

      {!loading && !busy && result && (
        <section
          className={`mb-5 df-fade border rounded-lg p-3 ${
            result.failed || result.fksFailed ? "border-err/40 bg-err/8" : result.invalid ? "border-warn/40 bg-warn/8" : "border-ok/40 bg-ok/8"
          }`}
        >
          <div className="flex items-start gap-2 mb-2">
            {result.failed || result.fksFailed
              ? <XCircle size={15} className="text-err shrink-0 mt-0.5" />
              : result.invalid
              ? <AlertTriangle size={15} className="text-warn shrink-0 mt-0.5" />
              : <CheckCircle2 size={15} className="text-ok shrink-0 mt-0.5" />}
            <div className="min-w-0 flex-1 text-[12.5px] font-semibold text-ink">
              Last copy — {result.label}: {fmtNum(result.created + result.replaced)} copied
              {result.failed ? ` · ${fmtNum(result.failed)} failed` : ""}
              {result.invalid ? ` · ${fmtNum(result.invalid)} not valid` : ""}
              {result.skipped ? ` · ${fmtNum(result.skipped)} skipped` : ""}
              {result.fksFailed ? ` · ${fmtNum(result.fksFailed)} foreign key(s) not added` : ""}
              <span className="text-mute font-normal"> · {fmtSecs(result.elapsedMs)}{result.timedOut ? " (stopped at the time budget)" : ""}</span>
            </div>
          </div>
          <div className="flex gap-2 flex-wrap mb-3">
            <Btn variant="outline" onClick={() => setShowLog((v) => !v)}>{showLog ? "Hide full log" : "Show full log"}</Btn>
            <Btn variant="outline" onClick={() => { navigator.clipboard?.writeText(copyLogText(result)).then(() => s.toast("success", "Copy log copied"), () => s.toast("error", "Could not copy — use Download log")); }}>Copy log</Btn>
            <Btn variant="outline" onClick={() => {
              const url = URL.createObjectURL(new Blob([copyLogText(result)], { type: "text/plain" }));
              const a = document.createElement("a");
              a.href = url;
              a.download = `object-copy-${result.kind}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
              a.click();
              URL.revokeObjectURL(url);
            }}>Download log</Btn>
            {result.objects.some((o) => o.status === "failed" && o.sql) && (
              <Btn variant="outline" onClick={() => {
                s.setSql(result.objects.filter((o) => o.status === "failed" && o.sql).map((o) => `-- ${o.name}: ${(o.error ?? "error").replace(/\s+/g, " ")}\n${o.sql}\n/`).join("\n\n"));
                s.openTab("worksheet", "Worksheet 1");
                s.toast("info", "Failed statements loaded in worksheet");
              }}>Open failed in worksheet</Btn>
            )}
          </div>
          {showLog && (
            <pre className="mb-3 font-mono text-[11px] leading-5 whitespace-pre overflow-auto p-2 bg-panel2 border border-bdr rounded max-h-72">{copyLogText(result)}</pre>
          )}
          <div className="flex gap-2 flex-wrap mb-3">
            <Tile label="Created" value={result.created} tone="ok" />
            {result.replaced > 0 && <Tile label="Replaced" value={result.replaced} tone="warn" />}
            <Tile label="Skipped" value={result.skipped} tone="neutral" />
            <Tile label="Failed" value={result.failed} tone={result.failed ? "err" : "neutral"} />
            {/* counted out of "created" rather than beside it: the object is there, it just
                does not work yet, and a tile is the only place that difference gets seen */}
            {result.invalid > 0 && <Tile label="Not valid (new)" value={result.invalid} tone="warn" />}
            {result.invalidInOrigin > 0 && <Tile label="Invalid in origin" value={result.invalidInOrigin} tone="neutral" />}
            {result.foreignKeys.length > 0 && (
              <Tile label="Foreign keys" value={result.fksCreated} tone={result.fksFailed ? "warn" : "accent"} />
            )}
          </div>

          {result.stopped && (
            <div className="mb-3 border border-err/40 bg-panel2 rounded-lg p-3 flex items-start gap-2.5">
              <ShieldAlert size={15} className="text-err shrink-0 mt-0.5" />
              <div className="min-w-0 text-[12.5px]">
                <div className="font-semibold text-ink">
                  Stopped at the first error — insufficient privileges on <span className="font-mono">{result.stopped.object}</span>
                </div>
                <div className="text-[11.5px] text-err mt-0.5 break-words">{result.stopped.error}</div>
                <div className="text-[12px] text-ink mt-2"><b>How to fix:</b> {result.stopped.advice}</div>
                {result.stopped.fix && (
                  <div className="mt-2 flex items-center gap-2 flex-wrap">
                    <pre className="font-mono text-[12px] bg-panel3 border border-bdr rounded px-2 py-1">{result.stopped.fix}</pre>
                    <Btn variant="outline" onClick={() => { navigator.clipboard?.writeText(result.stopped!.fix!).then(() => s.toast("success", "Grant copied"), () => s.toast("error", "Could not copy")); }}>Copy</Btn>
                  </div>
                )}
              </div>
            </div>
          )}

          {result.note && <p className="text-[12px] text-mute mb-3">{result.note}</p>}

          {result.failed > 0 && (
            <div className="mb-3">
              <div className="flex items-center gap-2 mb-1.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-mute">Failed</div>
                <Btn
                  variant="outline"
                  onClick={() => ignoreObjects(result.kind, result.objects.filter((o) => o.status === "failed").map((o) => ({ name: o.name, reason: o.error ?? "error" })))}
                  title="Never offer these objects for this target again"
                >
                  Ignore all failed
                </Btn>
              </div>
              <div className="space-y-1.5 max-h-96 overflow-auto">
                {result.objects
                  .filter((o) => o.status === "failed")
                  .map((o) => (
                    <div key={o.name} className="border border-err/30 rounded-lg px-3 py-2 flex items-start gap-2.5">
                      <XCircle size={14} className="text-err shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <span className="font-mono text-[12.5px] font-semibold">{o.name}</span>
                        <div className="text-[11.5px] text-err mt-0.5 break-words">{o.error}</div>
                        {o.internalError && (
                          <div className="mt-1.5 text-[11.5px] text-soft border border-warn/30 bg-warn/8 rounded px-2 py-1.5 break-words">
                            <span className="font-semibold text-warn">
                              Oracle internal error in the {o.internalError.where} database
                              {o.internalError.argument ? ` — ${o.internalError.code} [${o.internalError.argument}]` : ` — ${o.internalError.code}`}
                            </span>
                            <div className="mt-0.5">{o.internalError.advice}</div>
                          </div>
                        )}
                        {o.sql && (
                          <details className="mt-1">
                            <summary className="text-[11px] text-mute cursor-pointer">Statement that failed</summary>
                            <pre className="mt-1 font-mono text-[11px] whitespace-pre-wrap break-words bg-panel2 border border-bdr rounded px-2 py-1 max-h-40 overflow-auto">{o.sql}</pre>
                          </details>
                        )}
                      </div>
                      {(ignoredByKind[result.kind] ?? []).some((x) => x.name === o.name)
                        ? <span className="text-mute text-[11px] shrink-0">Ignored</span>
                        : <Btn variant="outline" onClick={() => ignoreObjects(result.kind, [{ name: o.name, reason: o.error ?? "error" }])} title="Never offer this object for this target again">Ignore always</Btn>}
                    </div>
                  ))}
              </div>
            </div>
          )}

          {result.invalid > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-mute mb-1.5">Created, but not valid</div>
              <div className="space-y-1.5">
                {reasonGroups(result.objects, (o) => o.warning).map((g) => (
                  <div key={g.reason} className="border border-warn/30 rounded-lg px-3 py-2 flex items-start gap-2.5">
                    <AlertTriangle size={14} className="text-warn shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="text-[12px] text-soft">
                        {g.reason} <span className="text-mute">— {fmtNum(g.names.length)}</span>
                      </div>
                      <Names names={g.names} />
                      {result.objects.filter((o) => o.warning === g.reason && o.compileErrors?.length).map((o) => (
                        <details key={o.name} className="mt-1.5">
                          <summary className="text-[11.5px] cursor-pointer">
                            <span className="font-mono font-semibold">{o.name}</span>
                            <span className="text-err"> — {o.compileErrors![0]}</span>
                            {o.compileErrors!.length > 1 && <span className="text-mute"> (+{o.compileErrors!.length - 1} more)</span>}
                          </summary>
                          <ul className="mt-1 pl-4 list-disc text-[11.5px] text-err space-y-0.5">
                            {o.compileErrors!.map((e, i) => <li key={i} className="break-words">{e}</li>)}
                          </ul>
                        </details>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {result.invalidInOrigin > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-mute mb-1.5">Already invalid in origin ({result.sourceSchema})</div>
              <div className="border border-bdr rounded-lg px-3 py-2">
                <div className="text-[12px] text-soft">
                  These are invalid in the source too, so the copy did not break them. Fix them there first.
                </div>
                {result.objects.filter((o) => o.originInvalid).map((o) => (
                  <details key={o.name} className="mt-1.5">
                    <summary className="text-[11.5px] cursor-pointer">
                      <span className="font-mono font-semibold">{o.name}</span>
                      {o.originErrors?.[0] && <span className="text-mute"> — {o.originErrors[0]}</span>}
                      {(o.originErrors?.length ?? 0) > 1 && <span className="text-mute"> (+{o.originErrors!.length - 1} more)</span>}
                    </summary>
                    <ul className="mt-1 pl-4 list-disc text-[11.5px] text-mute space-y-0.5">
                      {(o.originErrors ?? []).map((e, i) => <li key={i} className="break-words">{e}</li>)}
                    </ul>
                  </details>
                ))}
              </div>
            </div>
          )}

          {result.skipped > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-mute mb-1.5">Not copied</div>
              <div className="space-y-1.5">
                {reasonGroups(result.objects, (o) => (o.status === "skipped" ? o.reason ?? "Skipped." : undefined)).map((g) => (
                  <div key={g.reason} className="border border-bdr rounded-lg px-3 py-2">
                    <div className="text-[12px] text-soft">
                      {g.reason} <span className="text-mute">— {fmtNum(g.names.length)}</span>
                    </div>
                    <Names names={g.names} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {result.fksFailed > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-mute mb-1.5">Foreign keys not added</div>
              <div className="space-y-1.5">
                {result.foreignKeys
                  .filter((f) => f.status === "failed")
                  .map((f) => (
                    <div key={`${f.table}.${f.name}`} className="border border-warn/30 rounded-lg px-3 py-2 flex items-start gap-2.5">
                      <AlertTriangle size={14} className="text-warn shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <span className="font-mono text-[12.5px] font-semibold">{f.name}</span>
                        <span className="text-[11px] text-mute"> on {f.table}</span>
                        <div className="text-[11.5px] text-err mt-0.5 break-words">{f.error}</div>
                      </div>
                    </div>
                  ))}
              </div>
              <p className="text-[11.5px] text-mute mt-1.5">
                A foreign key names a second table. One that points at a table this copy did not bring across cannot be added
                until that table is there — copy it and run this again, and the missing keys are filled in.
              </p>
            </div>
          )}

          {/* what this kind carries, in the backend's own words — the same sentence the
              confirmation dialog was written from, so the two cannot describe different copies */}
          <p className="text-[11.5px] text-mute">{objectCopyKindSummary(plan, result.kind)?.note}</p>
        </section>
      )}

      {loading && (
        <div className="py-16 flex justify-center">
          <Spinner label="Reading both data dictionaries…" />
        </div>
      )}

      {busy && (
        <div className="py-16 flex flex-col items-center gap-2">
          <Spinner label={`Copying ${plan?.sourceSchema}'s ${plan?.label.toLowerCase()} into ${plan?.targetSchema}…`} />
          <div className="text-[11.5px] text-mute">
            {fmtSecs(now - (run?.startedAt ?? now))} elapsed — the copy runs on the backend and cannot be cancelled.
          </div>
        </div>
      )}

      {!loading && !busy && plan && (
        <>
          <div className="grid xl:grid-cols-2 gap-4">
            <section className="min-w-0">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-mute mb-2">Object type</h3>
              <div className="space-y-1.5">
                {plan.breakdown.map((b) => (
                  <label
                    key={b.kind}
                    className={`flex items-start gap-2.5 border rounded-lg px-3 py-2 cursor-pointer transition-colors ${
                      b.kind === kind ? "border-accent/60 bg-accentdim" : "border-bdr hover:border-accent/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name={`object-copy-kind-${key}`}
                      checked={b.kind === kind}
                      onChange={() => {
                        // re-read rather than just remember: the counts for every kind are
                        // already on the plan, but the objects themselves are only carried for
                        // the kind it was read for
                        setObjectCopyOptions(key, { kind: b.kind });
                        reread(b.kind);
                      }}
                      className="mt-0.5 accent-[var(--accent)]"
                      aria-label={`Copy ${b.label}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[12.5px] font-semibold">{b.label}</span>
                        <span className="text-[11px] text-mute">{fmtNum(b.total)}</span>
                        {(() => {
                          const ign = ignoredCount(b.kind, b.total, b.conflicts);
                          if (b.conflicts === 0 && ign === 0) return null;
                          // green once nothing is left to bring across: everything is either
                          // in the target already or deliberately ignored
                          const complete = b.total > 0 && b.conflicts + ign >= b.total;
                          return (
                            <>
                              {/* ignored objects count as settled, so the number reaches the total */}
                              <Badge tone={complete ? "ok" : existing === "replace" && b.kind === kind ? "err" : "warn"}>
                                {b.conflicts + ign} already in target
                              </Badge>
                              {ign > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => { e.preventDefault(); setIgnoredOpen((k) => (k === b.kind ? null : b.kind)); }}
                                  className="text-[11px] text-mute underline decoration-dotted hover:text-ink"
                                  title="Show the ignored objects"
                                  aria-expanded={ignoredOpen === b.kind}
                                >
                                  {ign} ignored
                                </button>
                              )}
                            </>
                          );
                        })()}
                      </div>
                      <div className="text-[11.5px] text-mute mt-0.5">{b.note}</div>
                      {ignoredOpen === b.kind && (ignoredByKind[b.kind] ?? []).length > 0 && (
                        <ul className="mt-2 space-y-1.5 max-h-48 overflow-auto border-t border-bdr pt-2" onClick={(e) => e.preventDefault()}>
                          {(ignoredByKind[b.kind] ?? []).map((x) => (
                            <li key={x.name} className="flex items-start gap-2 min-w-0">
                              <div className="min-w-0 flex-1">
                                <span className="font-mono text-[12px] font-semibold">{x.name}</span>
                                <div className="text-[11px] text-mute break-words">{x.reason} · ignored {x.at.slice(0, 10)}</div>
                              </div>
                              <Btn variant="outline" onClick={() => setIgnoredFor(b.kind, (ignoredByKind[b.kind] ?? []).filter((y) => y.name !== x.name))}>Stop ignoring</Btn>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <Btn
                      variant="outline"
                      className="shrink-0"
                      title={`Refresh ${b.label.toLowerCase()}`}
                      aria-label={`Refresh ${b.label.toLowerCase()}`}
                      onClick={() => {
                        // re-reading a type also selects it: the object list is only carried for one type
                        setObjectCopyOptions(key, { kind: b.kind });
                        reread(b.kind);
                      }}
                    >
                      <RefreshCw size={13} /> Refresh
                    </Btn>
                  </label>
                ))}
              </div>
            </section>

            <section className="min-w-0">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-mute mb-2">Objects the target already has</h3>
              <div className="space-y-1.5">
                {(["skip", "replace"] as CopyExisting[]).map((mode) => (
                  <label
                    key={mode}
                    className={`flex items-start gap-2.5 border rounded-lg px-3 py-2 cursor-pointer transition-colors ${
                      existing === mode
                        ? mode === "replace"
                          ? "border-err/60 bg-err/8"
                          : "border-accent/60 bg-accentdim"
                        : "border-bdr hover:border-accent/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name={`object-copy-existing-${key}`}
                      checked={existing === mode}
                      onChange={() => setObjectCopyOptions(key, { existing: mode })}
                      className="mt-0.5 accent-[var(--accent)]"
                      aria-label={
                        mode === "skip"
                          ? "Leave existing objects alone"
                          : summary?.replaceInPlace
                          ? "Replace existing objects with the source's"
                          : "Drop and recreate existing objects"
                      }
                    />
                    <div className="min-w-0">
                      {/* naming the choice after what it does: a view is not dropped, its own
                          CREATE OR REPLACE lands on top of the old one */}
                      <div className="text-[12.5px] font-semibold">
                        {mode === "skip"
                          ? "Leave them alone"
                          : summary?.replaceInPlace
                          ? "Replace them with the source's"
                          : "Drop and recreate them"}
                      </div>
                      <div className="text-[11.5px] text-mute mt-0.5">
                        {/* the cost of a replacement is the backend's to describe: dropping a
                            table is not dropping an index, and only it knows which kind this is */}
                        {mode === "skip"
                          ? "Only what is missing from the target is created. Safe to re-run: a second copy fills in whatever failed the first time."
                          : summary?.replaceNote ?? "Each existing object is dropped before it is recreated."}
                      </div>
                    </div>
                  </label>
                ))}
              </div>

              {/* a sequence is a row in the dictionary and a view is text, so neither occupies
                  a segment there is any tablespace to keep — the choice is left out for those
                  kinds rather than shown and quietly ignored */}
              {summary?.hasTablespace !== false && (
                <>
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-mute mt-3 mb-2">Tablespace</h3>
                  <label
                    className={`flex items-start gap-2.5 border rounded-lg px-3 py-2 cursor-pointer transition-colors ${
                      preserveTablespace ? "border-accent/60 bg-accentdim" : "border-bdr hover:border-accent/40"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={preserveTablespace}
                      onChange={(e) => setObjectCopyOptions(key, { preserveTablespace: e.target.checked })}
                      className="mt-0.5 accent-[var(--accent)]"
                      aria-label="Keep the source tablespace"
                    />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold">Keep the source tablespace</div>
                      <div className="text-[11.5px] text-mute mt-0.5">
                        {preserveTablespace
                          ? `Each object is created in the tablespace it has in ${plan.sourceSchema}, and fails if ${plan.targetName} has no tablespace of that name.`
                          : `Objects are created in ${plan.targetSchema}'s default tablespace. Storage sizing is left to the target either way.`}
                      </div>
                    </div>
                  </label>
                </>
              )}

              {/* a scheduler job runs by itself at its next start date, so whether the copy
                  switches it on is the one choice that decides what the target does next */}
              {summary?.activates && (
                <>
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-mute mt-3 mb-2">Schedule</h3>
                  <label
                    className={`flex items-start gap-2.5 border rounded-lg px-3 py-2 cursor-pointer transition-colors ${
                      enableJobs ? "border-warn/60 bg-warn/8" : "border-bdr hover:border-accent/40"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={enableJobs}
                      onChange={(e) => setObjectCopyOptions(key, { enableJobs: e.target.checked })}
                      className="mt-0.5 accent-[var(--accent)]"
                      aria-label="Enable jobs as in the source"
                    />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold">Enable jobs as in the source</div>
                      <div className="text-[11.5px] text-mute mt-0.5">
                        {enableJobs
                          ? `Jobs enabled in ${plan.sourceSchema} start running on their schedule in ${plan.targetName} as soon as they are created.`
                          : `Every job is created disabled, so nothing runs in ${plan.targetName} until you enable it.`}
                      </div>
                    </div>
                  </label>
                </>
              )}
            </section>
          </div>

          {ignoredNow.length > 0 && (
            <div className="border border-bdr rounded-lg p-3 mt-4 text-[12.5px]">
              <div className="flex items-center gap-2 flex-wrap">
                <EyeOff size={14} className="text-mute shrink-0" />
                <span className="text-ink">
                  <b>{ignoredNow.length}</b> {(summary?.label ?? plan.label).toLowerCase()} always ignored for {plan.targetName}
                </span>
                <span className="flex-1" />
                <Btn variant="outline" onClick={() => setShowIgnored((v) => !v)}>{showIgnored ? "Hide ignored" : "Show ignored"}</Btn>
                {showIgnored && <Btn variant="outline" onClick={() => setIgnoredFor(kind, [])}>Stop ignoring all</Btn>}
              </div>
              {showIgnored && (
                <ul className="mt-2 space-y-1.5 max-h-72 overflow-auto">
                  {ignoredNow.map((x) => (
                    <li key={x.name} className="flex items-start gap-2 min-w-0">
                      <div className="min-w-0 flex-1">
                        <span className="font-mono text-[12.5px] font-semibold">{x.name}</span>
                        <div className="text-[11.5px] text-mute break-words">{x.reason} · ignored {x.at.slice(0, 10)}</div>
                      </div>
                      <Btn variant="outline" onClick={() => setIgnoredFor(kind, ignoredNow.filter((y) => y.name !== x.name))}>Stop ignoring</Btn>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <ObjectPicker
            plan={plan}
            names={names}
            onChange={(next) => setObjectCopyOptions(key, { names: next })}
            ignored={ignoredNow.map((x) => x.name)}
            onIgnore={(picked) => ignoreObjects(kind, picked.map((name) => ({ name, reason: "Ignored from the object list" })))}
          />

          <div className="grid xl:grid-cols-2 gap-4 mt-4">
            <div className="border border-bdr rounded-lg p-3">
              <div className="text-[12.5px]">
                <b>{fmtNum(total)}</b> of {fmtNum(summary?.total ?? plan.total)}{" "}
                {(summary?.label ?? plan.label).toLowerCase()} selected
                {conflicts > 0 && (
                  <>
                    , <b className={existing === "replace" ? "text-err" : "text-warn"}>{fmtNum(conflicts)}</b> of them already in{" "}
                    <span className="font-mono">{plan.targetSchema}</span>
                  </>
                )}
              </div>
              {blocked > 0 && (
                <div className="text-[11.5px] text-warn mt-1.5">
                  {fmtNum(blocked)} of them sit on something <span className="font-mono">{plan.targetSchema}</span> has
                  not got and will be reported as skipped — copy the {summary?.baseLabel ?? "tables"} across first if
                  you want them.
                </div>
              )}
              {overCap && (
                <div className="text-[11.5px] text-warn mt-1.5">
                  Over the {fmtNum(plan.cap)}-object cap for one request — copy a smaller selection.
                </div>
              )}
            </div>

            <div className="flex flex-col gap-3">
              {blocker && (
                <div className="border border-err/40 bg-err/8 rounded-lg p-3 flex items-start gap-2.5">
                  <ShieldAlert size={15} className="text-err shrink-0 mt-0.5" />
                  <div className="text-[12.5px] text-ink">{blocker}</div>
                </div>
              )}
              <div>
                <Btn
                  variant={existing === "replace" && conflicts > 0 ? "danger" : "primary"}
                  onClick={copy}
                  disabled={!!blocker || total === 0 || overCap || busy}
                  title={total === 0 ? "Move at least one object across to copy it" : undefined}
                >
                  <Copy size={13} />
                  {existing === "replace" && conflicts > 0 ? "Replace and copy" : "Copy into target"}
                </Btn>
              </div>
            </div>
          </div>
        </>
      )}

      {!loading && !busy && !plan && !run?.error && (
        <div className="border border-dashed border-bdr rounded-xl p-10 text-center text-mute text-[12.5px]">
          <Database size={20} className="mx-auto mb-2 opacity-60" />
          Pick a source and a target above, then <b className="text-soft">Read both schemas</b> to see what a copy would create and
          what the target already has.
        </div>
      )}
    </div>
  );
}

/**
 * The two lists a copy is chosen from: everything the source has on the left, everything this
 * run will copy on the right, and the arrows between them.
 *
 * Shaped after SQL Developer's own object picker, including the name filter over the left
 * list. Two native multi-select lists rather than rows of checkboxes, because that is what
 * gives ctrl-click, shift-click and type-ahead for free on a list that can run to hundreds of
 * tables — and double-clicking one moves it, which is the shortcut everybody tries.
 *
 * The filter narrows the left list only, and **the "move all" arrow moves what the filter is
 * showing**: filtering to `SALES_%` and pressing it is how you pick a whole family of tables at
 * once. The counts in the headings say how many that is before it happens.
 */
function ObjectPicker({
  plan,
  names,
  onChange,
  ignored,
  onIgnore,
}: {
  plan: ObjectCopyPlan;
  names: string[];
  onChange: (next: string[]) => void;
  /** names on this target's always-ignore list for the kind being shown */
  ignored: string[];
  onIgnore: (names: string[]) => void;
}) {
  const [filter, setFilter] = useState("");
  const [leftPicked, setLeftPicked] = useState<string[]>([]);
  const [rightPicked, setRightPicked] = useState<string[]>([]);

  const chosen = useMemo(() => new Set(names), [names]);
  const ignoredSet = useMemo(() => new Set(ignored), [ignored]);
  /** whatever is highlighted in either list and not ignored yet */
  const toIgnore = [...leftPicked, ...rightPicked].filter((n) => !ignoredSet.has(n));
  // both lists stay in the dictionary's order however the names were moved about, so the same
  // object is always in the same place
  const available = useMemo(() => {
    const needle = filter.trim().toUpperCase();
    return plan.items.filter((i) => !chosen.has(i.name) && (!needle || i.name.toUpperCase().includes(needle)));
  }, [plan.items, chosen, filter]);
  const selected = useMemo(() => plan.items.filter((i) => chosen.has(i.name)), [plan.items, chosen]);

  const set = (next: Set<string>) => onChange(plan.items.filter((i) => next.has(i.name)).map((i) => i.name));
  const add = (add: string[]) => {
    set(new Set([...chosen, ...add]));
    setLeftPicked([]);
  };
  const remove = (drop: string[]) => {
    const gone = new Set(drop);
    set(new Set([...chosen].filter((n) => !gone.has(n))));
    setRightPicked([]);
  };

  const listCls =
    "w-full h-56 rounded-md bg-panel2 border border-bdr text-[12px] font-mono text-ink p-1 focus:border-accent focus:outline-none";

  return (
    <section className="mt-4">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-2">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-mute">
          {plan.label} to copy
        </h3>
        <label className="flex items-center gap-2">
          <span className="text-[11px] text-mute">Name</span>
          <SearchInput historyKey={`object-copy:${plan.label}`}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter the list on the left…"
            className={`${inputCls} w-64 font-mono`}
            aria-label={`Filter ${plan.label.toLowerCase()} by name`}
          />
        </label>
      </div>

      <div className="flex items-stretch gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] text-mute mb-1">
            In {plan.sourceSchema}, not selected — {fmtNum(available.length)}
            {filter.trim() && <> of {fmtNum(plan.items.length - selected.length)}</>}
          </div>
          <select
            multiple
            className={listCls}
            value={leftPicked}
            onChange={(e) => setLeftPicked(Array.from(e.target.selectedOptions, (o) => o.value))}
            onDoubleClick={() => leftPicked.length && add(leftPicked)}
            aria-label={`${plan.label} available to copy`}
          >
            {available.map((i) => (
              <option key={i.name} value={i.name} className="px-1 py-0.5">
                {i.name}
                {itemTag(i)}
                {ignoredSet.has(i.name) ? " · ignored" : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col justify-center gap-1.5 shrink-0">
          <Btn variant="toolbar" title="Copy the selected objects" onClick={() => add(leftPicked)} disabled={!leftPicked.length}>
            <ChevronRight size={14} />
          </Btn>
          <Btn
            variant="toolbar"
            title={filter.trim() ? "Copy every object the filter is showing" : "Copy every object"}
            onClick={() => add(available.map((i) => i.name))}
            disabled={!available.length}
          >
            <ChevronsRight size={14} />
          </Btn>
          <Btn variant="toolbar" title="Leave the selected objects out" onClick={() => remove(rightPicked)} disabled={!rightPicked.length}>
            <ChevronLeft size={14} />
          </Btn>
          <Btn variant="toolbar" title="Leave every object out" onClick={() => remove([...chosen])} disabled={!selected.length}>
            <ChevronsLeft size={14} />
          </Btn>
          <Btn
            variant="toolbar"
            title="Always ignore the highlighted objects for this target"
            aria-label="Always ignore the highlighted objects for this target"
            onClick={() => { onIgnore(toIgnore); setLeftPicked([]); setRightPicked([]); }}
            disabled={!toIgnore.length}
          >
            <EyeOff size={14} />
          </Btn>
        </div>

        <div className="min-w-0 flex-1">
          <div className="text-[11px] text-mute mb-1">
            Will be copied into {plan.targetSchema} — {fmtNum(selected.length)}
          </div>
          <select
            multiple
            className={listCls}
            value={rightPicked}
            onChange={(e) => setRightPicked(Array.from(e.target.selectedOptions, (o) => o.value))}
            onDoubleClick={() => rightPicked.length && remove(rightPicked)}
            aria-label={`${plan.label} chosen for this copy`}
          >
            {selected.map((i) => (
              <option key={i.name} value={i.name} className="px-1 py-0.5">
                {i.name}
                {itemTag(i)}
                {ignoredSet.has(i.name) ? " · ignored" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* the second half of the legend explains a mark that only a kind built on something
          else can carry, so it is left out when nothing in these lists can be marked with it */}
      <p className="text-[11px] text-mute mt-1.5">
        Ctrl-click and shift-click pick several; double-click moves one. A name marked{" "}
        <span className="font-mono">· in target</span> already exists in {plan.targetSchema} and is what the choice above
        decides the fate of
        {plan.items.some((i) => i.missingBase) && (
          <>
            ; one marked <span className="font-mono">· needs …</span> is built on something that is not there yet, and
            copying it would only report that
          </>
        )}
        .
      </p>
    </section>
  );
}

/**
 * What a name is marked with in the two lists.
 *
 * An `<option>` holds text and nothing else, so both marks are suffixes rather than badges.
 * "In target" is the short one because the choice above already says what happens to it; the
 * other one names the object it is built on, because that is the thing the user has to go and
 * copy. Only one mark is shown, and a missing base object wins it: an object that cannot be
 * created at all is not about to be skipped or replaced either.
 */
function itemTag(i: ObjectCopyPlan["items"][number]): string {
  if (i.missingBase) return `  ·  needs ${i.missingBase}`;
  return i.existsInTarget ? "  ·  in target" : "";
}

/**
 * Objects gathered under the sentence the backend wrote about them — `of` picks that sentence
 * and returns nothing for the objects this list is not about.
 *
 * A flat list is the least useful part of a result: "already in the target" two hundred times
 * is two hundred rows saying one thing. One row per sentence says it once, and the small
 * groups go first because those are the ones worth reading — the handful of indexes whose
 * table has not been copied yet, rather than the two hundred that were already there.
 */
function reasonGroups(
  objects: ObjectCopyObjectResult[],
  of: (o: ObjectCopyObjectResult) => string | undefined
): { reason: string; names: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const o of objects) {
    const reason = of(o);
    if (!reason) continue;
    groups.set(reason, [...(groups.get(reason) ?? []), o.name]);
  }
  return [...groups]
    .map(([reason, names]) => ({ reason, names }))
    .sort((a, b) => a.names.length - b.names.length || a.reason.localeCompare(b.reason));
}

/** A group's names, up to two dozen of them — past that the count is the only readable part. */
function Names({ names }: { names: string[] }) {
  return (
    <div className="font-mono text-[11.5px] text-mute mt-0.5 break-words">
      {names.slice(0, 24).join(", ")}
      {names.length > 24 ? `, +${fmtNum(names.length - 24)} more` : ""}
    </div>
  );
}

/** The reason this copy cannot run at all, or null. The backend refuses each of these too. */
function copyBlocker(plan: ObjectCopyPlan): string | null {
  if (plan.sameSchema) {
    return `"${plan.sourceName}" and "${plan.targetName}" are the same schema on the same database — there is nothing to copy between them.`;
  }
  if (plan.targetReadOnly) {
    return `"${plan.targetName}" is read-only. Edit the connection and disable read-only mode before copying into it.`;
  }
  if (plan.targetSystemSchema) {
    return `${plan.targetSchema} is an Oracle-maintained schema — copying into it from here is blocked.`;
  }
  return null;
}

function Tile({ label, value, tone }: { label: string; value: number; tone: "ok" | "warn" | "err" | "accent" | "neutral" }) {
  const tones = {
    ok: "border-ok/40 text-ok",
    warn: "border-warn/40 text-warn",
    err: "border-err/40 text-err",
    accent: "border-accent/40 text-accenthi",
    neutral: "border-bdr text-soft",
  };
  return (
    <div className={`border rounded-lg px-3 py-1.5 ${tones[tone]}`}>
      <div className="text-[15px] font-semibold leading-tight">{fmtNum(value)}</div>
      <div className="text-[10.5px] uppercase tracking-wider text-mute">{label}</div>
    </div>
  );
}
