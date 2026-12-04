import { parseOwnedObject } from "../utils/ownedObject";
import { useOpenObjectDdl } from "./useEditorObjectDdl";
import { packageRoutineOffset } from "../utils/objectReference";
import type { Tab } from "../types";
import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, CircleAlert, Copy, Download, FileCode2, FileSymlink, GitCompareArrows, Hammer, Info, Lightbulb, Loader2, Package, PenLine, Play, RefreshCw, Search } from "lucide-react";
import { useStudio } from "../state/store";
import { api, type ObjectSource, type PackagePeer } from "../utils/api";
import CodeEditor, { type CodeEditorHandle } from "./CodeEditor";
import { clearUndoHistory } from "./useEditorUndo";
import { editKey, getEdits, objectEditIdentity, setEdits } from "../utils/editBuffers";
import { hintForError } from "../utils/plsqlHints";
import { Btn, Badge, Spinner, ToolbarSep, Modal } from "./ui";
import PackageExport from "./PackageExport";
import PackageSyncDialog from "./PackageSyncDialog";
import ObjectDetailsBar, { formatMaterializedViewRefreshDate, formatObjectDate } from "./ObjectDetailsBar";
import VersionHistory from "./VersionHistory";
import AiAssistant from "./AiAssistant";
import { useAiContext } from "../state/aiContext";
import { PACKAGE_AI_TASKS, type AiTask } from "../utils/ai";

/** Oracle code types editable + compilable in place (BODY variants are reached via the SPEC/BODY toggle). */
const EDITABLE = new Set(["PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE", "VIEW"]);
const GITHUB_REPOSITORY_KEY = "dataforge-github-repository";
const GITHUB_FILES_KEY = "dataforge-github-plsql-files";
type GitHubRepository = { url?: string; branch?: string; path?: string };

function configuredRepository(): GitHubRepository | null {
  try {
    const config = JSON.parse(localStorage.getItem(GITHUB_REPOSITORY_KEY) ?? "{}") as GitHubRepository;
    return config.url ? config : null;
  } catch { return null; }
}

/** Keep the Repository tab in sync with a successful server-side GitHub write. */
function recordGitHubFile(name: string, type: string, path: string) {
  try {
    const existing = JSON.parse(localStorage.getItem(GITHUB_FILES_KEY) ?? "[]") as Array<Record<string, unknown>>;
    const file = { id: `${name}-${type}`, name, type, path, state: "Synced", updated: "Just now" };
    localStorage.setItem(GITHUB_FILES_KEY, JSON.stringify([...existing.filter((f) => f.id !== file.id), file]));
  } catch { /* repository history is a convenience; compilation remains successful */ }
}

function plsqlOffset(text: string): { lines: number; cols: number } {
  const m = /\b(procedure|function|package(\s+body)?|trigger|type(\s+body)?|view)\b/i.exec(text);
  if (!m) return { lines: 0, cols: 0 };
  const before = text.slice(0, m.index);
  const nl = before.lastIndexOf("\n");
  return { lines: before.split("\n").length - 1, cols: nl < 0 ? m.index : m.index - nl - 1 };
}

interface PanelError {
  line: number;
  position: number;
  text: string;
  attribute: string; // ERROR | WARNING (as returned by user_errors)
  part: "spec" | "body";
  displayLine: number;
  displayCol: number;
}

type ResultPanel =
  | { kind: "success"; label: string; at: string }
  | { kind: "errors"; label: string; at: string; errors: PanelError[] }
  | { kind: "exec"; message: string; line: number; part: "spec" | "body" };

/** What a diagnostic usually means and what to try — looked up locally, no provider needed. */
function HintBlock({ hint }: { hint: ReturnType<typeof hintForError> }) {
  if (!hint) return null;
  return (
    <div className="ml-4 mr-4 mb-1.5 pl-3 border-l-2 border-warn/50 text-[11.5px] leading-relaxed">
      <p className="text-soft">
        <span className="font-mono font-semibold text-warn">{hint.code}</span> — {hint.meaning}
      </p>
      <p className="text-mute">
        {hint.fix}
      </p>
    </div>
  );
}

/** Same hint, for the single-error "statement failed" panel. */
function ErrorHint({ text }: { text: string }) {
  const hint = hintForError(text);
  if (!hint) return null;
  return (
    <div className="mt-1.5">
      <HintBlock hint={hint} />
    </div>
  );
}

/** In-place PL/SQL editor for live connections: edit, compile (spec/body/all) and
 *  navigate user_errors by clicking them. Non-Oracle / read-only cases fall back to a viewer. */
function LiveObjectEditor({ connId, object, tabId, owner, objectType, routineSource }: { connId: string; object: string; tabId: string; owner?: string; objectType?: string; routineSource?: Tab["routineSource"] }) {
  const s = useStudio();
  const { setTabDirty } = s;
  const conn = s.connections.find((c) => c.id === connId);
  const [src, setSrc] = useState<ObjectSource | null>(null);
  const { toast } = s;
  const openObjectDdl = useOpenObjectDdl(s.activeTabId === tabId ? connId : undefined, owner ?? src?.owner, undefined, src?.type === "PACKAGE" ? {
    name: src.name, owner: owner ?? src.owner ?? conn?.user?.toUpperCase(), payload: s.tabs?.find(tab => tab.id === tabId)?.payload,
  } : undefined);
  const [fetchErr, setFetchErr] = useState<string | null>(null);
  const memKey = editKey(connId, objectEditIdentity(object, objectType, owner));
  const [part, setPartState] = useState<"spec" | "body">(() => getEdits(memKey)?.part ?? "spec");
  const [spec, setSpec] = useState("");
  const [body, setBody] = useState("");
  const [orig, setOrig] = useState({ spec: "", body: "" });
  const [baseline, setBaseline] = useState<{ spec: string | null; body: string | null }>({ spec: null, body: null });
  const [peers, setPeers] = useState<PackagePeer[]>([]);
  const [presenceError, setPresenceError] = useState(false);
  const [saveConflict, setSaveConflict] = useState<string | null>(null);
  const [editorId] = useState(() => "editor_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2));
  const [loaded, setLoaded] = useState(false);
  const [inlineAi, setInlineAi] = useState<{ task: AiTask; selection: number } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [syncSpecOpen, setSyncSpecOpen] = useState(false);
  const syncSpecButton = useRef<HTMLButtonElement>(null);
  const [historyPart, setHistoryPart] = useState<"spec" | "body" | null>(null);
  const compareButton = useRef<HTMLButtonElement>(null);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [propertiesLoading, setPropertiesLoading] = useState(false);
  const [propertiesError, setPropertiesError] = useState<string | null>(null);
  const [properties, setProperties] = useState<ObjectSource["properties"]>();
  const loadProperties = async () => {
    setPropertiesLoading(true);
    setPropertiesError(null);
    try {
      const fresh = await api.source(connId, object, objectType ?? src?.type ?? undefined, owner ?? src?.owner);
      if (fresh.error && !fresh.properties?.length) throw new Error(fresh.error);
      if (mounted.current) setProperties(fresh.properties);
    } catch (e) { setPropertiesError((e as Error).message); }
    finally { setPropertiesLoading(false); }
  };
  const [compiling, setCompiling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(false);
  const [panel, setPanel] = useState<ResultPanel | null>(null);
  const [activeErr, setActiveErr] = useState<{ part: "spec" | "body"; line: number } | null>(null);
  /** index of the error row whose hint is expanded (two errors can share a line) */
  const [hintIdx, setHintIdx] = useState<number | null>(null);
  const editorRef = useRef<CodeEditorHandle>(null);
  const revealedRoutine = useRef<Tab["routineSource"]>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const copyErrors = async () => {
    if (!panel || panel.kind === "success") return;
    const report = panel.kind === "exec"
      ? `${object} (${panel.part}) — Statement failed\nLine ${panel.line}: ${panel.message}`
      : `${object} — ${panel.label}\n${panel.errors.map((e) =>
        `${e.attribute} (${e.part}) ${e.displayLine}:${e.displayCol}: ${e.text}`
      ).join("\n")}`;
    try {
      let copied = false;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(report);
          copied = true;
        } catch { /* Try selection-based copying when clipboard access is denied. */ }
      }
      if (!copied) {
        // HTTP access from another device may not expose the Clipboard API.
        const focused = document.activeElement;
        const field = document.createElement("textarea");
        field.value = report;
        field.style.cssText = "position:fixed;left:-9999px;top:0";
        document.body.appendChild(field);
        try {
          field.select();
          copied = document.execCommand("copy");
        } finally {
          field.remove();
          if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
        }
      }
      if (!copied) throw new Error("Clipboard access is unavailable.");
      s.toast("success", "Compilation errors copied");
    } catch {
      s.toast("error", "Could not copy compilation errors. Check your browser clipboard permissions.");
    }
  };

  useEffect(() => {
    let alive = true;
    api.source(connId, object, objectType, owner)
      .then((r) => {
        if (!alive) return;
        setSrc(r);
        setProperties(r.properties);
        const specSrc = r.source ?? "";
        const bodySrc = r.bodySource ?? "";
        const mem = getEdits(memKey);
        setOrig(mem?.original ?? { spec: specSrc, body: bodySrc });
        setBaseline(mem ? mem.baseline ?? { spec: null, body: null } : { spec: specSrc, body: bodySrc });
        setSpec(mem?.spec ?? specSrc);
        setBody(mem?.body ?? bodySrc);
        setLoaded(true);
      })
      .catch((e: Error) => { if (alive) setFetchErr(e.message); });
    return () => { alive = false; };
  }, [connId, object, memKey, owner, objectType]);

  // keep in-progress edits + selected part while this tab is unmounted (inactive tabs unmount)
  useEffect(() => {
    if (loaded) setEdits(memKey, { spec, body, part, original: orig, baseline });
  }, [memKey, spec, body, part, loaded, orig, baseline]);

  const dirtySpec = loaded && spec !== orig.spec;
  const dirtyBody = loaded && body !== orig.body;
  const dirty = dirtySpec || dirtyBody;
  const presenceStatus = useRef({ dirty, part });
  presenceStatus.current = { dirty, part };
  const heartbeatRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (owner || src?.owner || !loaded || src?.type !== "PACKAGE") return;
    let alive = true;
    let sequence = 0;
    const heartbeat = () => {
      const request = ++sequence;
      const status = presenceStatus.current;
      void api.packagePresence(connId, { name: src.name, editorId, editing: status.dirty, part: status.part }).then(result => {
        if (alive && request === sequence) { setPeers(result.peers); setPresenceError(false); }
      }).catch(() => { if (alive && request === sequence) setPresenceError(true); });
    };
    heartbeatRef.current = heartbeat;
    heartbeat();
    const timer = setInterval(heartbeat, 5000);
    const resume = () => { if (!document.hidden) heartbeat(); };
    document.addEventListener("visibilitychange", resume);
    return () => {
      alive = false;
      heartbeatRef.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      void fetch("/api/connections/" + connId + "/package-presence", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: src.name, editorId, part: presenceStatus.current.part, leave: true }) }).catch(() => {});
    };
  }, [connId, src?.name, src?.type, loaded, editorId, owner, src?.owner]);
  useEffect(() => { heartbeatRef.current?.(); }, [dirty, part]);
  const reloadSource = async (announce = true) => {
    if (compiling || refreshing || propertiesLoading) return;
    setRefreshing(true);
    try {
      const fresh = await api.source(connId, object, objectType ?? src?.type ?? undefined, owner ?? src?.owner);
      if (!mounted.current) return;
      if (fresh.error || !fresh.source) throw new Error(fresh.error || "The object has no readable source.");
      const nextSpec = fresh.source;
      const nextBody = fresh.bodySource ?? "";
      const nextPart = fresh.bodySource != null ? part : "spec";
      setSrc(fresh);
      setProperties(fresh.properties);
      setSpec(nextSpec);
      setBody(nextBody);
      setOrig({ spec: nextSpec, body: nextBody });
      setBaseline({ spec: nextSpec, body: nextBody });
      setSaveConflict(null);
      setPartState(nextPart);
      clearUndoHistory(memKey);
      setEdits(memKey, { spec: nextSpec, body: nextBody, part: nextPart, original: { spec: nextSpec, body: nextBody }, baseline: { spec: nextSpec, body: nextBody } });
      setPanel(null);
      setActiveErr(null);
      setHintIdx(null);
      if (announce) s.toast("success", `${object} source refreshed from the database`);
    } catch (e) {
      if (mounted.current) s.toast("error", `Refresh failed: ${(e as Error).message}`);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };
  const refreshSource = () => {
    if (compiling || refreshing || propertiesLoading || syncSpecOpen) return;
    if (dirty) {
      s.askConfirm({
        title: `Refresh ${object} source?`,
        body: "Reload the current source from the database and discard your unsaved edits. For packages and types, both specification and body will be refreshed.",
        confirmLabel: "Discard edits & refresh",
        onConfirm: () => { void reloadSource(); },
      });
    } else {
      void reloadSource();
    }
  };
  useEffect(() => {
    setTabDirty(tabId, dirty);
  }, [setTabDirty, tabId, dirty]);

  const type = src?.type ?? null;
  const hasParts = type === "PACKAGE" || type === "TYPE";
  const hasBody = src?.bodySource != null;
  const showingBody = hasParts && part === "body" && hasBody;
  const historyOwner = owner ?? src?.owner;
  const canMatchHistory = !historyOwner || historyOwner === conn?.user || historyOwner === conn?.user?.toUpperCase();
  const text = showingBody ? body : spec;
  useEffect(() => {
    if (!routineSource || !loaded || revealedRoutine.current === routineSource) return;
    const { member } = routineSource;
    const bodyOffset = hasBody ? packageRoutineOffset(body, member) : undefined;
    const specOffset = bodyOffset === undefined ? packageRoutineOffset(spec, member) : undefined;
    const target = bodyOffset ?? specOffset;
    if (target !== undefined && showingBody !== (bodyOffset !== undefined)) {
      setPartState(bodyOffset === undefined ? "spec" : "body");
      setActiveErr(null);
      setHintIdx(null);
      return;
    }
    revealedRoutine.current = routineSource;
    if (target !== undefined) editorRef.current?.goToOffset(target);
    if (bodyOffset === undefined) toast("info", `Implementation of ${member} is unavailable in the visible package body.`);
  }, [routineSource, loaded, hasBody, body, spec, showingBody, toast]);
  const aiObjectName = [owner ?? src?.owner ?? conn?.user, object].filter(Boolean).map(name => `"${name!.replace(/"/g, '""')}"`).join('.');
  const aiSource = hasParts ? ['Specification (editor snapshot):', spec, 'Body (editor snapshot):', body].join('\n\n') : text;
  const askAi = useAiContext('object-editor', () => ({ connectionId: connId, objectName: aiObjectName,
    source: aiSource,
    data: { object, type, activePart: part, dirty, compilation: panel, error: fetchErr ?? src?.error, note: 'Source includes unsaved editor changes.' } }));
  const openPackageAi = (task: AiTask) => {
    if (askAi) askAi(task);
    else setInlineAi(current => ({ task, selection: (current?.selection ?? 0) + 1 }));
  };
  // Oracle-maintained schemas (SYS, SYSTEM, XDB…) are viewers only: nothing else in the
  // tree distinguishes SYS.STANDARD from your own package, and recompiling a dictionary
  // object can leave the instance unusable. The backend refuses these too.
  const systemObject = src?.systemObject === true;
  const fullAccess = s.accessRole === "Administrator" || s.accessRole === "Developer";
  const canWrite = !owner && !src?.owner && fullAccess;
  const editable = canWrite && !conn?.readOnly && !!type && EDITABLE.has(type) && !systemObject;
  const syncSpecBlock = !hasBody ? "A package body is required"
    : dirty ? "Save or discard your edits before syncing the spec"
    : conn?.status !== "connected" ? "Connect to the database to sync the spec"
    : undefined;
  const effType = type ? (showingBody ? `${type} BODY` : type) : null;
  const details = properties?.find((item) => item.type === effType);

  const setPart = (p: "spec" | "body") => {
    setPartState(p);
    setActiveErr(null);
    setHintIdx(null);
  };

  const onEdit = (v: string) => {
    (showingBody ? setBody : setSpec)(v);
    setActiveErr(null);
    setHintIdx(null);
  };

  /** Save & compile: runs each part's CREATE OR REPLACE (auto-versioned by the backend),
   *  then ALTER … COMPILE to read the fresh status + user_errors.
   *  Both calls are acknowledged (`true`) because the dialog in `compile` already named them. */
  const runCompile = async (parts: ("spec" | "body")[]) => {
    if (!type || compiling || refreshing || propertiesLoading) return;
    setCompiling(true);
    setPanel(null);
    setActiveErr(null);
    setHintIdx(null);
    let sourceSaved = false;
    try {
      const collected: PanelError[] = [];
      const statuses: string[] = [];
      for (const p of parts) {
        const source = p === "body" ? body : spec;
        const t = p === "body" ? `${type} BODY` : type;
        const q = type === "PACKAGE"
          ? await api.packageQuery(connId, source, src!.name, t, baseline[p])
          : await api.query(connId, source, true);
        const qe = q.error;
        if (qe) {
          // the statement itself failed (bad CREATE line, read-only, …) — nothing was saved
          if (type === "PACKAGE") setSaveConflict(qe.message);
          setPanel({ kind: "exec", message: `${qe.code}: ${qe.message}`, line: qe.line, part: p });
          if (p !== part) setPartState(p);
          setActiveErr({ part: p, line: qe.line });
          requestAnimationFrame(() => editorRef.current?.goTo(qe.line, 1));
          return;
        }
        sourceSaved = true;
        if (type === "PACKAGE") {
          const savedSource = "packageSource" in q && typeof q.packageSource === "string" ? q.packageSource : null;
          setBaseline(previous => ({ ...previous, [p]: savedSource }));
          setSaveConflict(null);
        }
        const v = q.versioned;
        if (v && v.action !== "UNCHANGED" && v.version != null) {
          s.toast("info", `${v.type} ${v.name} saved as v${v.version} in version history`);
        }
        setOrig((o) => (p === "body" ? { ...o, body: source } : { ...o, spec: source }));
        const r = await api.compile(connId, object, t, true);
        statuses.push(`${r.type} ${r.status}`);
        // GitHub is deliberately best-effort: the database compile is authoritative, and a
        // missing token/network problem must not make a successful Oracle compile look failed.
        const repo = configuredRepository();
        if (repo && r.errors.length === 0) {
          try {
            const synced = await api.githubSync({ repositoryUrl: repo.url!, branch: repo.branch || "main", directory: repo.path || "database/plsql", object, type: t, source });
            recordGitHubFile(object, t, synced.path);
            s.toast("info", `GitHub synced ${synced.path}${synced.commit ? ` · ${synced.commit.slice(0, 7)}` : ""}`);
          } catch (syncError) {
            s.toast("warning", `Compiled, but GitHub was not updated: ${(syncError as Error).message}`);
          }
        }
        const off = plsqlOffset(source);
        collected.push(
          ...r.errors.map((e) => ({
            ...e,
            part: p,
            displayLine: e.line + off.lines,
            displayCol: e.line === 1 ? e.position + off.cols : e.position,
          }))
        );
      }
      const at = new Date().toLocaleTimeString();
      const label = statuses.join(" · ");
      if (collected.length === 0) {
        setPanel({ kind: "success", label, at });
        s.toast("success", `${label} — compiled successfully`);
      } else {
        setPanel({ kind: "errors", label, at, errors: collected });
        s.toast("warning", `${collected.length} problem(s) — click one below to jump to it`);
      }
      s.bumpSchema(); // Versions tab + sidebar tree pick up the new state
    } catch (e) {
      s.toast("error", `Compile failed: ${(e as Error).message}`);
    } finally {
      if (sourceSaved && mounted.current) await loadProperties();
      setCompiling(false);
    }
  };

  /** Compiling overwrites the object that is live in the database — name it before running it. */
  const compile = (parts: ("spec" | "body")[]) => {
    if (!type || compiling || refreshing || propertiesLoading || syncSpecOpen) return;
    const what =
      parts.length > 1 ? `${type} ${object} (spec and body)` : parts[0] === "body" ? `${type} BODY ${object}` : `${type} ${object}`;
    s.askConfirm({
      title: `Save and compile ${object}?`,
      body: `${peers.length ? "Other open sessions: " + peers.map(peer => (peer.email ? peer.name + " <" + peer.email + ">" : peer.name) + " (" + (peer.editing ? "editing" : "viewing") + " " + peer.part + ")").join(", ") + ". Coordinate changes before saving. " : ""}${what} will be written to "${conn?.name ?? "this connection"}" with CREATE OR REPLACE — the version currently in the database is overwritten and dependent objects may go INVALID. The previous source is kept in version history.`,
      confirmLabel: "Save & compile",
      onConfirm: () => {
        void runCompile(parts);
      },
    });
  };

  const jumpTo = (e: PanelError, i: number) => {
    setActiveErr({ part: e.part, line: e.displayLine });
    setHintIdx((cur) => (cur === i ? null : i));
    if (e.part !== part) setPartState(e.part);
    requestAnimationFrame(() => editorRef.current?.goTo(e.displayLine, e.displayCol));
  };

  const problem = fetchErr ?? src?.error ?? (src && !src.source ? "The object has no readable source." : null);

  if (problem) {
    return (
      <div className="h-full df-fade">
        {details && <ObjectDetailsBar details={details} />}
        <div className="p-4">
          <div className="border border-err/40 bg-err/8 rounded-lg p-3.5 max-w-2xl flex items-start gap-2 text-[12.5px]">
            <CircleAlert size={15} className="text-err shrink-0 mt-0.5" />
            <span>{problem}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col min-h-0 df-fade">
      {src?.sourceNote && <p role="status" className="px-4 py-2 text-[12px] text-warn border-b border-bdrsoft">{src.sourceNote}</p>}
      {!owner && !src?.owner && type === "PACKAGE" && (
        <div role="status" className="px-4 py-2 border-b border-bdrsoft text-[12px] shrink-0 text-mute">
          {presenceError ? "Live presence unavailable; the list may be out of date. Save conflict checks remain active." : peers.length ? (
            <span className="text-warn">Also open in {peers.length} other session{peers.length === 1 ? "" : "s"}: {peers.map((peer, i) => <span key={peer.id}>{i > 0 ? "; " : ""}<strong>{peer.name}{peer.email && peer.email !== peer.name ? " (" + peer.email + ")" : ""}</strong> — {peer.editing ? "editing (unsaved changes)" : "viewing"} {peer.part === "body" ? "body" : "specification"}</span>)}. Coordinate before saving.</span>
          ) : "No other package editors detected in this workspace."}
        </div>
      )}
      {saveConflict && <div role="alert" className="px-4 py-2 text-[12px] text-warn bg-warn/8 border-b border-warn/30">
        <p>{saveConflict}</p>
        <Btn variant="outline" onClick={() => {
          const file = new Blob([spec + (body ? "\n/\n\n" + body + "\n/\n" : "")], { type: "text/plain" });
          const url = URL.createObjectURL(file);
          const link = document.createElement("a"); link.href = url; link.download = object + "-my-edits.sql"; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }}>Download my edits</Btn>
        <span className="ml-2">Keep a copy before using Refresh to reconcile with the database.</span>
      </div>}
      {/* toolbar */}
      <div className="flex items-center gap-2.5 px-4 py-2 border-b border-bdrsoft flex-wrap shrink-0">
        {/* SQL Developer's editor toolbar: flat icon-only buttons leading the row, grouped by
            a hairline. The action name lives in each title, which Btn reuses as the accessible
            name — an icon-only button must never be added here without one. */}
        <div className="flex items-center gap-0.5">
          {/* the find bar answers Ctrl+F, but only once the editor has focus — give it a
              visible way in, the way SQL Developer keeps its search strip on screen */}
          <Btn variant="toolbar" onClick={() => editorRef.current?.openFind()} title="Find in this source (Ctrl+F)">
            <Search size={15} />
          </Btn>
          <ToolbarSep />
          <Btn variant="outline" className="mx-2" onClick={refreshSource} disabled={!loaded || compiling || refreshing || propertiesLoading} title="Refresh source from the database">
            <RefreshCw size={15} className={refreshing ? "df-spin" : undefined} /> Refresh
          </Btn>
          <Btn variant="outline" onClick={() => { setPropertiesOpen(true); void loadProperties(); }} disabled={!loaded || compiling || refreshing || propertiesLoading} title="View object properties">
            <Info size={15} /> Properties
          </Btn>
          <ToolbarSep />
          {type === "PACKAGE" && loaded && (
            <>
              {fullAccess && <Btn variant="toolbar" ref={compareButton} onClick={() => setHistoryPart(showingBody ? "body" : "spec")} title="Compare Versions">
                <GitCompareArrows size={15} aria-hidden="true" />
              </Btn>}
              {editable && (
                <span className="inline-flex" title={syncSpecBlock}>
                  <Btn
                    variant="toolbar"
                    ref={syncSpecButton}
                    title="Sync Spec"
                    disabled={!!syncSpecBlock || compiling || refreshing || propertiesLoading || syncSpecOpen}
                    onClick={() => setSyncSpecOpen(true)}
                  >
                    <FileSymlink size={15} aria-hidden="true" />
                  </Btn>
                </span>
              )}
              <Btn variant="toolbar" onClick={() => setExportOpen(true)} title="Export package specification and body">
                <Download size={15} /> Export
              </Btn>
              <ToolbarSep />
            </>
          )}
          {canWrite && !systemObject && (type === "PROCEDURE" || type === "FUNCTION" || type === "PACKAGE") && (
            <>
              <Btn
                variant="outline"
                className="mx-2"
                onClick={() => s.openTab("run", `${object} (Run)`, object, undefined, undefined, connId)}
                title={`Run ${object} with parameter values`}
              >
                <Play size={15} className="text-ok" /> Test
              </Btn>
              {editable && <ToolbarSep />}
            </>
          )}
          {editable && hasParts && hasBody && (
            <Btn variant="toolbar" onClick={() => compile(["spec", "body"])} disabled={compiling || refreshing} title="Compile specification, then body">
              {compiling ? <Loader2 size={15} className="df-spin" /> : <Package size={15} />}
            </Btn>
          )}
          {editable && (
            <Btn
              variant="toolbar"
              onClick={() => compile([showingBody ? "body" : "spec"])}
              disabled={compiling || refreshing || !loaded}
              title={
                compiling
                  ? "Compiling…"
                  : `Save & compile the ${showingBody ? "body" : hasParts ? "specification" : "source"} (Ctrl+Enter)`
              }
            >
              {compiling ? <Loader2 size={15} className="df-spin" /> : <Hammer size={15} className="text-accenthi" />}
            </Btn>
          )}
          {!owner && !src?.owner && !editable && loaded && text && (
            <Btn
              variant="toolbar"
              title="Load this source into a worksheet to edit and run it"
              onClick={() => {
                s.openSqlWorksheet(text, `DDL: ${object}`, connId);
                s.toast("info", `${effType ?? "Object"} ${object} loaded — edit and run it (code objects are auto-versioned)`);
              }}
            >
              <PenLine size={15} />
            </Btn>
          )}
        </div>
        <ToolbarSep />
        {type === "PACKAGE" ? (
          <label className="inline-flex items-center gap-1.5 pl-2 rounded-md border border-bdr bg-panel text-accenthi">
            <Bot size={15} aria-hidden="true" />
            <select aria-label="AI package actions" className="bg-panel text-ink rounded-md py-1 pr-2 text-[12px] max-w-64" value="" disabled={!loaded}
              onChange={event => {
                const task = PACKAGE_AI_TASKS.find(item => item.id === event.target.value);
                if (task) openPackageAi(task.id);
              }}>
              <option value="" disabled>AI package actions</option>
              {PACKAGE_AI_TASKS.map(task => <option key={task.id} value={task.id}>{task.id === 'document' ? 'Explain / Document' : task.label}</option>)}
            </select>
          </label>
        ) : (
          <Btn variant="outline" onClick={() => askAi ? askAi('document') : setInlineAi(current => current ? null : { task: 'document', selection: 1 })}>AI · Explain / Document</Btn>
        )}
        <FileCode2 size={16} className="text-accent" />
        <h2 className="font-mono font-semibold text-[14px]">{object}</h2>
        <Badge tone="accent">{effType ?? "…"}</Badge>
        {dirty && !hasParts && <Badge tone="warn">modified</Badge>}
        {hasParts && (
          <div className="flex rounded-md border border-bdr overflow-hidden text-[11px] font-semibold" role="tablist" aria-label="Package component">
            {(["spec", "body"] as const).map((p) => {
              const disabled = p === "body" && !hasBody;
              const pDirty = p === "body" ? dirtyBody : dirtySpec;
              return (
                <button
                  key={p}
                  role="tab"
                  aria-selected={part === p && !disabled}
                  disabled={disabled}
                  title={disabled ? `${type} ${object} has no body` : p === "spec" ? "Specification" : "Body"}
                  onClick={() => setPart(p)}
                  className={`flex items-center gap-1 px-2.5 py-1 uppercase tracking-wide transition-colors ${
                    part === p && !disabled ? "bg-accentdim text-accenthi" : disabled ? "text-mute/50 cursor-not-allowed" : "text-mute hover:text-ink hover:bg-panel2"
                  }`}
                >
                  {p}
                  {pDirty && <span className="w-1.5 h-1.5 rounded-full bg-warn" aria-label={`${p} has unsaved changes`} />}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {details && <ObjectDetailsBar details={details} />}
      {inlineAi && <AiAssistant compact connectionId={connId} objectName={aiObjectName} source={aiSource} initialAction={inlineAi.task} taskSelection={inlineAi.selection} />}
      {/* editor */}
      {!loaded ? (
        <div className="p-4">
          <Spinner label={`Reading ${object} from the data dictionary…`} />
        </div>
      ) : (
        <div className="flex-1 min-h-0">
          <CodeEditor
            ref={editorRef}
            value={text}
            onChange={onEdit}
            onOpenObjectDdl={openObjectDdl}
            readOnly={!editable || refreshing || syncSpecOpen}
            errorLine={activeErr && activeErr.part === (showingBody ? "body" : "spec") ? activeErr.line : null}
            onCompile={editable ? () => compile([showingBody ? "body" : "spec"]) : undefined}
            ariaLabel={`${effType ?? "Object"} ${object} source`}
            historyKey={hasParts ? `${memKey}:${showingBody ? "body" : "spec"}` : memKey}
            foldKey={JSON.stringify([connId, owner ?? null, effType ?? null, object, hasParts ? (showingBody ? "body" : "spec") : null])}
          />
        </div>
      )}

      {/* compilation results panel */}
      {loaded && (
        <div className="shrink-0 border-t border-bdr bg-panel max-h-56 overflow-auto">
          {!panel ? (
            <p className="px-4 py-2 text-[11.5px] text-mute">
              {editable
                ? "Edit the source in place and press Compile (Ctrl+Enter) — the CREATE OR REPLACE is executed and auto-versioned, and errors from USER_ERRORS appear here. Click an error to jump to it and see a local diagnostic hint."
                : (owner ?? src?.owner)
                  ? `Source from ${owner ?? src?.owner} shown read-only for inspection.`
                : conn?.readOnly
                  ? "This connection is read-only — the source is shown for inspection only."
                  : systemObject
                    ? `${conn?.user?.toUpperCase() ?? "This"} is an Oracle-maintained schema — dictionary objects are shown read-only, because recompiling one can leave the instance unusable. Use "Edit in worksheet" if you really intend to.`
                    : "Source shown read-only — use \"Edit in worksheet\" to modify it."}
            </p>
          ) : panel.kind === "success" ? (
            <div className="flex items-center gap-2 px-4 py-2.5 text-[12.5px] text-ok">
              <CheckCircle2 size={15} /> Compiled successfully — {panel.label}
              <span className="text-mute text-[11px] ml-1">at {panel.at}</span>
            </div>
          ) : panel.kind === "exec" ? (
            <div className="px-4 py-2.5">
              <div className="flex items-start gap-2">
                <button
                  className="flex-1 text-left flex items-start gap-2 text-[12.5px] hover:bg-panel2 rounded px-1 -mx-1"
                  onClick={() => {
                    setActiveErr({ part: panel.part, line: panel.line });
                    if (panel.part !== part) setPartState(panel.part);
                    requestAnimationFrame(() => editorRef.current?.goTo(panel.line, 1));
                  }}
                  title="Jump to the reported line"
                >
                  <CircleAlert size={15} className="text-err shrink-0 mt-0.5" />
                  <span>
                    <span className="text-err font-semibold">Statement failed</span> — nothing was saved.{" "}
                    <span className="font-mono">{panel.message}</span>{" "}
                    <span className="text-mute">(line {panel.line})</span>
                  </span>
                </button>
                <Btn variant="outline" onClick={() => void copyErrors()} title="Copy the full compilation error">
                  <Copy size={12} /> Copy
                </Btn>
              </div>
              <ErrorHint text={panel.message} />
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 px-4 pt-2.5 pb-1.5 text-[12.5px] text-err font-semibold sticky top-0 bg-panel">
                <CircleAlert size={14} /> {panel.errors.length} problem(s) — {panel.label}
                <span className="text-mute text-[11px] font-normal ml-1">at {panel.at}</span>
                <Btn variant="outline" className="ml-auto" onClick={() => void copyErrors()} title="Copy all compilation errors and warnings">
                  <Copy size={12} /> Copy
                </Btn>
              </div>
              <ul>
                {panel.errors.map((e, i) => {
                  const hint = hintForError(e.text);
                  return (
                    <li key={i}>
                      <button
                        className="w-full text-left flex items-center gap-2 px-4 py-1 text-[12px] font-mono text-soft hover:bg-panel2 transition-colors"
                        onClick={() => jumpTo(e, i)}
                        title={
                          hint
                            ? `Go to line ${e.displayLine}, column ${e.displayCol} — and show what ${hint.code} usually means`
                            : `Go to line ${e.displayLine}, column ${e.displayCol}`
                        }
                      >
                        <Badge tone={e.attribute === "WARNING" ? "warn" : "err"}>{e.attribute === "WARNING" ? "WARN" : "ERROR"}</Badge>
                        {hasParts && <span className="text-[10px] uppercase text-mute w-9">{e.part}</span>}
                        <span className="text-mute shrink-0">
                          {e.displayLine}:{e.displayCol}
                        </span>
                        <span className="truncate">{e.text}</span>
                        {hint && (
                          <Lightbulb
                            size={12}
                            className={`ml-auto shrink-0 ${hintIdx === i ? "text-warn" : "text-mute"}`}
                            aria-label="Suggested fix available"
                          />
                        )}
                      </button>
                      {hintIdx === i && hint && <HintBlock hint={hint} />}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      {propertiesOpen && (
        <Modal title={`Properties — ${object}`} onClose={() => setPropertiesOpen(false)} width={680}>
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-[11.5px] text-mute">Database local time. Last DDL change includes recompilation and other DDL operations.</p>
              <Btn variant="outline" disabled={propertiesLoading} onClick={() => void loadProperties()}><RefreshCw size={13} /> Refresh</Btn>
            </div>
            {propertiesLoading ? <Spinner label="Reading object properties…" /> : propertiesError ? (
              <p role="alert" className="text-[12px] text-err">{propertiesError}</p>
            ) : properties?.length ? properties.map((item) => (
              <section key={item.type} className="border border-bdr rounded-lg p-3">
                <div className="flex items-center gap-2 mb-3"><span className="text-[12px] font-semibold">{item.type}</span><Badge tone={item.status === "VALID" ? "ok" : "err"}>{item.status}</Badge></div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-[12px]">
                  <dt className="text-mute">Owner</dt><dd className="font-mono break-all">{item.owner}</dd>
                  <dt className="text-mute">Name</dt><dd className="font-mono break-all">{object}</dd>
                  <dt className="text-mute">Object ID</dt><dd>{item.objectId}</dd>
                  <dt className="text-mute">Created</dt><dd>{item.created ? formatObjectDate(item.created) : "Unavailable"}</dd>
                  <dt className="text-mute">Last DDL change</dt><dd>{item.lastDdlTime ? formatObjectDate(item.lastDdlTime) : "Unavailable"}</dd>
                  {item.type === "MATERIALIZED VIEW" && (
                    <><dt className="text-mute">Last refresh</dt><dd>{formatMaterializedViewRefreshDate(item.lastRefreshDate)}</dd></>
                  )}
                </dl>
              </section>
            )) : <p className="text-[12px] text-mute">No object properties are available.</p>}
          </div>
        </Modal>
      )}
      {exportOpen && (
        <PackageExport object={object} spec={spec} body={hasBody ? body : null} dirty={dirty} onClose={() => setExportOpen(false)} />
      )}
      {syncSpecOpen && src && (
        <PackageSyncDialog connId={connId} name={src.name} onClose={() => {
          setSyncSpecOpen(false);
          requestAnimationFrame(() => syncSpecButton.current?.focus());
        }} onDone={async () => {
          s.bumpSchema();
          if (mounted.current) await reloadSource(false);
        }} />
      )}
      {fullAccess && historyPart && (
        <Modal title={`Compare Versions — ${historyOwner ? `${historyOwner}.` : ""}${object}`} width={1280} onClose={() => {
          setHistoryPart(null);
          compareButton.current?.focus();
        }}>
          {canMatchHistory ? (
            <div className="flex h-[min(66vh,740px)] min-w-0 flex-col">
              <label className="flex shrink-0 items-center gap-2 px-3 text-[12px] text-soft">
                Package component
                <select data-dialog-autofocus className="rounded border border-bdr bg-panel px-2 py-1" value={historyPart} onChange={event => setHistoryPart(event.target.value === "body" ? "body" : "spec")}>
                  <option value="spec">Specification</option>
                  <option value="body" disabled={!hasBody}>Body</option>
                </select>
              </label>
              <div className="min-h-0 flex-1">
                <VersionHistory key={historyPart} target={{ connectionId: connId, name: object, type: historyPart === "body" ? "PACKAGE BODY" : "PACKAGE" }} />
              </div>
            </div>
          ) : (
            <p className="text-[12px] text-soft">Open this package from a connection for {historyOwner} to see its saved versions.</p>
          )}
        </Modal>
      )}
    </div>
  );
}

/** Every connection is live, so the source always comes from the data dictionary.
 *  The old mock branch (sample tables + canned DDL) was unreachable and is gone. */
export default function ObjectEditor({ object, tabId, connectionId, objectType, routineSource }: {
  object: string; tabId: string; connectionId?: string; objectType?: string; routineSource?: Tab["routineSource"];
}) {
  const s = useStudio();
  const owned = parseOwnedObject(object);
  const conn = s.connections.find((c) => c.id === (owned?.connId ?? connectionId ?? s.activeConnId));
  if (conn?.live && owned) return <LiveObjectEditor key={object} connId={conn.id} object={owned.name} owner={owned.owner} objectType={owned.type} tabId={tabId} routineSource={routineSource} />;
  if (conn?.live) return <LiveObjectEditor key={`${conn.id}.${object}`} connId={conn.id} object={object} objectType={objectType} tabId={tabId} routineSource={routineSource} />;
  return (
    <div className="h-full grid place-items-center p-6 text-center text-[12.5px] text-mute">
      <p>
        No connection selected — pick one in the sidebar to open{" "}
        <span className="font-mono text-soft">{object}</span>.
      </p>
    </div>
  );
}
