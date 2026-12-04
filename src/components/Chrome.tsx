import { Bot, Info, Keyboard, Moon, PanelLeft, ShieldCheck, Sun } from "lucide-react";
import { useState } from "react";
import { schemaOf, useStudio } from "../state/store";
import { api } from "../utils/api";
import { Btn, Field, Modal, inputCls } from "./ui";
import DesktopMenu from "./DesktopMenu";
import FontSizeControl from "./FontSizeControl";
import appPackage from "../../package.json";

/**
 * Change your own password — the one account action that is not Administrator-only, so a
 * Developer, Analyst or Viewer is not stuck asking someone else to rotate their credential.
 *
 * Authentication is HTTP Basic: there is no server session to re-issue, so once the stored
 * password changes the browser keeps replaying the old one and every request 401s. The
 * dialog ends by saying so instead of leaving the app to fail on its next call.
 */
function ChangePassword({ onClose }: { onClose: () => void }) {
  const s = useStudio();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const submit = async () => {
    setError(null);
    if (next.length < 8) return setError("The new password must be at least 8 characters.");
    if (next !== repeat) return setError("The two new-password entries do not match.");
    setBusy(true);
    try {
      await api.changeOwnPassword(current, next);
      setDone(true);
      s.toast("success", "Password changed — sign in again with the new one");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="text-[12.5px] text-soft space-y-2">
        <p className="text-ok font-semibold">Your password has been changed.</p>
        <p>
          This app signs in over HTTP Basic, so your browser is still sending the old password and the next
          request it makes will fail. Close this window and sign in again with the new one — a private window
          is the quickest way to get a fresh prompt.
        </p>
        <div className="pt-1">
          <Btn variant="primary" onClick={onClose}>
            Done
          </Btn>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <Field label="Current password">
        <input type="password" className={inputCls} value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      </Field>
      <Field label="New password" hint="At least 8 characters.">
        <input type="password" className={inputCls} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
      </Field>
      <Field label="Repeat new password">
        <input type="password" className={inputCls} value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" />
      </Field>
      {error && <div className="text-[12px] text-err">{error}</div>}
      <div className="flex justify-end gap-2 pt-1">
        <Btn variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Btn>
        <Btn variant="primary" onClick={() => void submit()} disabled={busy || !current || !next}>
          {busy ? "Changing…" : "Change password"}
        </Btn>
      </div>
    </div>
  );
}

export function TitleBar() {
  const s = useStudio();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const conn = s.connections.find((c) => c.id === s.activeConnId);

  return (
    <>
    <header className="desktop-titlebar flex items-center gap-2 px-3 border-b border-bdr shrink-0">
      {/* brand */}
      <div className="flex items-center gap-2 mr-2">
        <div className="desktop-brand-icon flex items-center justify-center">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M5 7c0-1.7 3.1-3 7-3s7 1.3 7 3v10c0 1.7-3.1 3-7 3s-7-1.3-7-3V7z" stroke="white" strokeWidth="2" />
            <ellipse cx="12" cy="7" rx="7" ry="3" fill="white" />
          </svg>
        </div>
        <span className="text-[12px] font-semibold tracking-tight">
          Oracle <span className="font-semibold">DataForge</span>
        </span>
      </div>

      <button
        type="button"
        onClick={s.toggleSidebar}
        className={`p-1.5 rounded-md transition-colors ${s.sidebarOpen ? "text-accenthi bg-accentdim" : "text-mute hover:text-soft hover:bg-panel3"}`}
        title="Toggle explorer (Ctrl+B)"
        aria-label="Toggle explorer panel"
        aria-pressed={s.sidebarOpen}
      >
        <PanelLeft size={15} />
      </button>

      {/* active connection pill */}
      {conn && (
        <div className="hidden sm:flex items-center gap-2 border border-bdr rounded-full pl-2 pr-3 h-7 text-[11.5px]" title={`${conn.host}:${conn.port} as ${conn.user}`}>
          <span className={`w-2 h-2 rounded-full ${conn.status === "connected" ? "bg-ok shadow-[0_0_6px_var(--ok)]" : conn.status === "error" ? "bg-err" : "bg-mute"}`} />
          <span className="font-medium text-soft">{conn.name}</span>
          <span className="text-mute uppercase text-[10px]">Oracle</span>
        </div>
      )}

      <div className="ml-auto flex items-center gap-1">
        <Btn onClick={() => s.openTab("ai", "AI Assistant")} title="Open Strata Local AI Assistant"><Bot size={14} /> AI</Btn>
        <button
          type="button"
          onClick={() => setAboutOpen(true)}
          className="flex items-center gap-1.5 h-7 px-2 rounded-md text-[11px] text-mute hover:text-soft hover:bg-panel3 transition-colors"
          aria-label="About Oracle DataForge"
        >
          <Info size={14} /> <span>About</span>
        </button>
        <FontSizeControl label="App" value={s.appFontSize} defaultSize={13} onChange={s.setAppFontSize} align="right" />
        <button
          type="button"
          onClick={() => setAccountOpen(true)}
          className="hidden md:flex items-center gap-1.5 h-7 px-2 rounded-md border border-bdr text-[10.5px] text-mute hover:text-soft hover:border-accent/60 hover:bg-accentdim transition-colors"
          title={s.session?.name ? `Signed in as ${s.session.name} — open account settings` : "Server-enforced access role for this session"}
        >
          <ShieldCheck size={13} className="text-accenthi" />
          <span className="text-soft font-medium">{s.accessRole}</span>
        </button>
        <button
          type="button"
          onClick={() => setShortcutsOpen(true)}
          className="p-1.5 rounded-md text-mute hover:text-soft hover:bg-panel3 transition-colors"
          title="Keyboard shortcuts (Ctrl+/)"
          aria-label="Keyboard shortcuts"
        >
          <Keyboard size={15} />
        </button>
        <button
          type="button"
          onClick={s.toggleTheme}
          className="p-1.5 rounded-md text-mute hover:text-soft hover:bg-panel3 transition-colors"
          title={`Switch to ${s.theme === "dark" ? "light" : "dark"} mode`}
          aria-label="Toggle color theme"
        >
          {s.theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>

      {aboutOpen && (
        <Modal title="About Oracle DataForge" onClose={() => setAboutOpen(false)} width={500}>
          <div className="space-y-4 text-[12.5px] text-soft">
            <div>
              <div className="text-[18px] font-semibold text-ink">Oracle DataForge</div>
              <div className="font-mono text-accenthi">Version {appPackage.version}</div>
            </div>
            <p>A browser workspace for Oracle Database development and administration.</p>
            <div>
              <div className="font-semibold text-ink mb-1">What you can do</div>
              <ul className="list-disc pl-5 space-y-1">
                <li>Browse database objects and select a connection directly in the SQL worksheet.</li>
                <li>Edit, compile, test, and export PL/SQL package code.</li>
                <li>Inspect table data, dependencies, execution plans, and version history.</li>
                <li>Import Oracle DataForge and SQL Developer connections, including Autonomous Database wallets.</li>
                <li>Create, copy, run, disable, and drop Scheduler jobs; inspect their run logs.</li>
                <li>Inspect sessions, active SQL, cached execution plans, and waits.</li>
                <li>Disable triggers and identify disabled triggers and jobs by their gray appearance.</li>
              </ul>
            </div>
            <section aria-label="Changelog">
              <h3 className="font-semibold text-ink mb-1">Changelog</h3>
              <div className="font-mono text-accenthi">1.4.23 — 2026-12-04</div>
              <p className="mt-1 mb-2">Ctrl-click (⌘-click on Mac) to open object DDL or jump to procedure and function source in SQL and PL/SQL editors, including worksheets and routines in other packages. The same shortcut opens DDL from schema browser rows.</p>
              <div className="font-mono text-accenthi">1.4.22 — 2026-12-03</div>
              <p className="mt-1 mb-2">Search and filter fields, including editor Find boxes, suggest up to 10 recent searches. Reloading or reopening the app clears the history.</p>
              <div className="font-mono text-accenthi">1.4.21 — 2026-12-03</div>
              <p className="mt-1 mb-2">Indent SQL and PL/SQL with Tab, follow matching parentheses and indentation guides, and edit visible code while blocks and nested queries stay folded. Worksheets and PL/SQL editors remember their folds when reopened.</p>
              <div className="font-mono text-accenthi">1.4.20 — 2026-12-03</div>
              <p className="mt-1 mb-2">Find text in worksheets, mark search matches in a chosen color, and double-click a word to mark words that contain it.</p>
              <div className="font-mono text-accenthi">1.4.19 — 2026-12-03</div>
              <p className="mt-1 mb-2">Sort and filter package test cursor results, manage columns, inspect full values, and export rows from each cursor grid.</p>
              <div className="font-mono text-accenthi">1.4.18 — 2026-12-03</div>
              <p className="mt-1 mb-2">Package tests now keep fetching Oracle cursor results after short batches, up to the selected row limit. The default is 5,000 rows per cursor, with options up to 100,000.</p>
              <div className="font-mono text-accenthi">1.4.17 — 2026-12-03</div>
              <p className="mt-1 mb-2">Open Sync Spec from the package editor toolbar to preview and add missing routine declarations. The editor refreshes the source and compiler diagnostics after saving.</p>
              <div className="font-mono text-accenthi">1.4.16 — 2026-12-03</div>
              <p className="mt-1 mb-2">See object status, owner, and creation and DDL dates when opening Oracle objects. The details bar shows table statistics, package compiler counts for the specification and body, trigger state and firing events, materialized view refresh time, and details for views, indexes, and Scheduler jobs. Object dates use AM/PM.</p>
              <div className="font-mono text-accenthi">1.4.15 — 2026-12-02</div>
              <p className="mt-1 mb-2">Compare pasted text or local files side by side, highlight edits, and jump between changes from Tools → Text Compare.</p>
              <div className="font-mono text-accenthi">1.4.14 — 2026-12-02</div>
              <p className="mt-1 mb-2">Open and edit local text files in workspace tabs, format or minify JSON, align text by separator, and select rectangular blocks of text.</p>
              <div className="font-mono text-accenthi">1.4.13 — 2026-12-02</div>
              <p className="mt-1 mb-2">Compare large package versions side by side, jump between changes, and open saved specification or body comparisons from the package editor.</p>
              <div className="font-mono text-accenthi">1.4.12 — 2026-12-02</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Package tests load up to 5,000 rows per cursor by default, with options up to 100,000 and pagination for the loaded results.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.11 — 2026-12-02</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Adjust and save the font size of the worksheet’s Query Result grid, tabs, menus, and buttons.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.10 — 2026-12-02</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Use AI in the package editor to find bugs, propose fixes, and add procedures or functions from requirements or existing routines.</li>
                <li>Generate package tests and validate them against supplied execution results.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.9 — 2026-12-02</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Prevent duplicate Oracle pools when requests overlap, and close pools still opening when you disconnect.</li>
                <li>Release Oracle sessions when a connection test fails.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.8 — 2026-12-01</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Prevent saved-password disclosure after an Administrator account changes during verification.</li>
                <li>Limit simultaneous Administrator password checks when revealing saved Oracle passwords.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.7 — 2026-12-01</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Fix Ctrl+Z undo and Ctrl+Y / Ctrl+Shift+Z redo across object editors (packages spec/body, functions, procedures, triggers, types, and views) and the SQL worksheet.</li>
                <li>Preserve undo/redo history across Enter auto-indent, Tab indentation, Find &amp; Replace, autocomplete accepts, and package spec/body tab switches.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.6 — 2026-12-01</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Require comparison evidence for AI claims that proposed SQL is byte-for-byte unchanged or a verified token match.</li>
                <li>Distinguish inspected logic, exact text equality, and runtime equivalence in SQL reviews.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.5 — 2026-12-01</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Require evidence for ANY_VALUE support and scalar-function evaluation claims in AI SQL proposals.</li>
                <li>Reinforce child GROUP BY rewrites, full CLOB values, original aliases, and explicit JSON caller changes after metadata reads.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.4 — 2026-12-01</div>
              <ul className="list-disc pl-4 space-y-1 mb-3">
                <li>Improve AI SQL proposals with lossless CLOB aggregation guidance, stable ordering, and explicit output-format changes.</li>
                <li>Inspect key constraints and character-length semantics, and distinguish proposed SQL from executed tests.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.3 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Find named PL/SQL routines directly and preserve source continuation when AI evidence is clipped.</li>
                <li>Allow longer source investigations and require implementation evidence before proposing routine changes.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.2 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Save AI responses with questions, search conversation transcripts, and reopen previous conversations for follow-ups.</li>
                <li>Keep interrupted replies readable and make the current target and fresh attachment choices clear when continuing a saved chat.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.1 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Search and reuse saved AI prompts from every AI panel, with task, object, and date details.</li>
                <li>Keep prompt history in this browser per workspace account, with individual deletion and clear-history controls.</li>
              </ul>
              <div className="font-mono text-accenthi">1.4.0 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Ask Strata AI from every workspace tool using the selected session, SQL, object, findings, or loaded view context.</li>
                <li>Investigate RAC sessions and DBA sections with read-only evidence, and open suggested IDE tools or SQL proposals for review.</li>
              </ul>
              <div className="font-mono text-accenthi">1.3.2 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Show Strata generation speed, token usage, cache reuse, queue time, and first-token latency for each answer.</li>
                <li>Inspect model context usage, DataForge's character budget, and usage across database tool rounds.</li>
              </ul>
              <div className="font-mono text-accenthi">1.3.1 — 2026-11-30</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Configure the Strata API URL, API key, and model from AI Settings.</li>
                <li>Discover models and save encrypted credentials without restarting DataForge.</li>
                <li>Support Strata on localhost and private LAN IP addresses.</li>
                <li>Respect disconnected database targets and require reconnect before AI metadata reads.</li>
                <li>Reset AI history when a connection target changes and discard interrupted sessions.</li>
              </ul>
              <div className="font-mono text-accenthi">1.3.0 — 2026-11-29</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Add a Strata Local AI workspace with conversation history, database evidence, and Markdown exports.</li>
                <li>Explain, write, review, test, and document SQL and PL/SQL directly from worksheets and object editors.</li>
                <li>Investigate tuning and failed jobs with bounded metadata tools and cached plans; open generated scripts for review.</li>
              </ul>
              <div className="font-mono text-accenthi">1.2.4 — 2026-11-29</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Browse other users' schemas with the connection tree's familiar object categories.</li>
                <li>Inspect schema-qualified DDL, source, properties, and package/type bodies using the current connection's privileges.</li>
                <li>Show labeled reconstructed definitions when Oracle restricts original DDL, while keeping cross-schema editors read-only.</li>
                <li>Require a version increase and About changelog update for every merged pull request.</li>
              </ul>
              <div className="font-mono text-accenthi">1.2.3 — 2026-11-29</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Run SHOW USER and handle SQL statement terminators correctly in the worksheet.</li>
                <li>Create worksheets with the + button and select connections ordered by recent use.</li>
                <li>Remember each worksheet's selected connection when switching tabs and reopening the app.</li>
              </ul>
              <div className="font-mono text-accenthi">1.2.2 — 2026-11-27</div>
              <ul className="list-disc pl-5 space-y-1 mt-1 mb-3">
                <li>Show workspace account emails for other sessions viewing or editing the same package.</li>
                <li>Fix LAN connections through the development proxy while preserving origin checks and authentication.</li>
              </ul>
              <div className="font-mono text-accenthi">1.2.1 — 2026-11-27</div>
              <ul className="list-disc pl-5 space-y-1 mt-1">
                <li>See other sessions viewing or editing a package specification or body.</li>
                <li>Block stale package saves when database source changes, preserving local edits for download and reconciliation.</li>
              </ul>
            </section>
            <a className="text-accenthi hover:underline" href="https://github.com/rammsguns/OracleDataForge" target="_blank" rel="noopener noreferrer">Project repository ↗</a>
            <div className="flex justify-end"><Btn variant="outline" onClick={() => setAboutOpen(false)}>Close</Btn></div>
          </div>
        </Modal>
      )}

      {accountOpen && (
        <Modal title="Account" onClose={() => setAccountOpen(false)} width={440}>
          <div className="mb-4 text-[12.5px] text-soft space-y-0.5">
            <div>
              <span className="text-mute">Signed in as</span> <span className="font-medium text-ink">{s.session?.name ?? "—"}</span>
            </div>
            {s.session?.email && <div className="font-mono text-[12px] text-mute">{s.session.email}</div>}
            <div>
              <span className="text-mute">Role</span> <span className="font-medium text-ink">{s.accessRole}</span>
            </div>
          </div>
          {/* three states, and they are not interchangeable: no session at all means the server
              never authenticated this browser (the role chip is showing its Viewer fallback,
              not a real role), while a session with no email is the break-glass token or a
              workspace that has no accounts yet — neither has a stored password to rotate */}
          {!s.session ? (
            <div className="text-[12.5px] text-mute">
              This browser is not signed in — the server did not authenticate it, so the role above is a
              fallback rather than a role you hold. Reload the page and sign in, then reopen this dialog.
            </div>
          ) : s.session.email ? (
            <ChangePassword onClose={() => setAccountOpen(false)} />
          ) : (
            <div className="text-[12.5px] text-mute">
              {s.session.accountsConfigured
                ? "You are signed in with the break-glass token, which has no stored account. Sign in as a workspace account to change its password."
                : "This workspace has no accounts yet, so there is no password to change. Create one in Administration first."}
            </div>
          )}
        </Modal>
      )}

      {shortcutsOpen && (
        <Modal title="Keyboard shortcuts" onClose={() => setShortcutsOpen(false)} width={420}>
          <table className="w-full text-[12.5px]">
            <tbody>
              {[
                ["Run statement", "Ctrl + Enter"],
                ["Format SQL", "Ctrl + Shift + F"],
                ["Save script", "Ctrl + S"],
                ["New worksheet", "Ctrl + T"],
                ["Toggle explorer", "Ctrl + B"],
                ["Accept autocomplete", "Tab / Enter"],
                ["Close dialog / menu", "Esc"],
              ].map(([what, keys]) => (
                <tr key={what} className="border-b border-bdrsoft last:border-0">
                  <td className="py-2 text-soft">{what}</td>
                  <td className="py-2 text-right">
                    {keys.split(" + ").map((k, i) => (
                      <span key={i}>
                        {i > 0 && <span className="text-mute mx-1">+</span>}
                        <kbd>{k}</kbd>
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      )}
    </header>
    <DesktopMenu onAbout={() => setAboutOpen(true)} onShortcuts={() => setShortcutsOpen(true)} onAccount={() => setAccountOpen(true)} />
    </>
  );
}

const CONN_LABEL: Record<string, string> = {
  connected: "Connected",
  idle: "Not connected",
  error: "Connection failed",
};

export function StatusBar() {
  const s = useStudio();
  const conn = s.connections.find((c) => c.id === s.activeConnId);
  const schema = schemaOf(conn);
  return (
    <footer className="desktop-statusbar h-6 flex items-center gap-4 px-3 border-t border-bdr bg-panel text-[11px] text-mute shrink-0">
      <span className="flex items-center gap-1.5">
        <span
          className={`w-1.5 h-1.5 rounded-full ${
            conn?.status === "connected" ? "bg-ok" : conn?.status === "error" ? "bg-err" : "bg-mute"
          }`}
        />
        {conn ? `${CONN_LABEL[conn.status] ?? conn.status} · ${conn.name}` : "No connection"}
      </span>
      {schema && <span className="hidden md:inline">Schema: {schema}</span>}
      {s.result && !s.result.error && (
        <span className="hidden md:inline tabular-nums">
          Last run: {s.result.rowsReturned} rows / {s.result.durationMs} ms
        </span>
      )}
      <span className="ml-auto hidden sm:inline">UTF-8 · Worksheet auto-commit {s.autoCommit ? 'on' : 'off'}</span>
      <span className="tabular-nums">Ln {s.sql.split("\n").length}</span>
    </footer>
  );
}
