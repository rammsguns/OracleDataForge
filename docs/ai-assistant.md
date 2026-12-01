# Strata Local AI assistant

Oracle DataForge's AI workspace helps with Oracle SQL, PL/SQL, tuning, schema design,
troubleshooting, Scheduler jobs, migrations, test scripts and technical documentation.
Use **AI** in the title bar or **Tools → AI Assistant · Strata Local**. Worksheets have
an **AI Assistant** button; object editors have **AI · Explain / Document**.

## AI in workspace tools

Every workspace feature has an **Ask AI** control, including Performance, Sessions,
DBA Manager/Advisor, table data/design, ER Diagram, dependencies, versions, invalid
objects, routine tests, job runs, history, comparison/migration, repository and workspace
administration. AI opens beside the tool on wide screens and fills the tool area on smaller
screens; **Close tool AI** returns to the tool. Discussions survive switching workspace tabs.
Opening the panel checks Strata status; inference starts only when you click **Ask**.

The panel captures the selected item and already-loaded evidence when opened. Expand
**View context** to inspect the exact snapshot or exclude it from the next request.
**Use latest view** captures a new selection or refreshed results while keeping the
conversation. Each question labels its snapshot time; polling does not silently replace
the snapshot. Changing the connection, connection endpoint, identity or role clears the
tool conversation. Context and conversations stay in memory.

- **Sessions:** select a row and choose **Investigate session with AI**. The snapshot
  includes RAC instance/SID/serial, resource statistics, cached active SQL, plan and waits
  when loaded. AI can re-read that exact session; recycled or disconnected sessions are
  reported as stale. Cached plans contain estimates and cumulative counters remain cumulative.
- **Performance:** use **Tune with AI** on a slow statement, or ask about the dashboard's
  metrics, resources, waits and storage. Missing privileges stay explicit.
- **DBA Manager:** use **Ask AI about [section]** for the current page, including memory,
  storage, parameters, jobs, backup/recovery, resource limits and roles/grants. AI can
  fetch one bounded, fixed read-only catalog section at a time. These helpers follow the
  same Administrator/Developer role gate as the corresponding IDE views.
- **Editors/designers:** selections, unsaved source, compilation errors, explicit plans,
  metadata and table design drafts can be explained or reviewed without replacing edits.
- **Comparison/migration:** both source and target are labeled; fresh database evidence
  starts off. Select the intended connection explicitly before enabling fresh reads.
  Query history also starts with fresh reads off because history has no connection identity.

Application result rows, row edit values, routine input/output values, cursor rows, account
details and password forms are not automatically attached. Snapshots use explicitly chosen
fields, omit secret-key fields, and are capped at 24,000 characters with visible clipping.
Source has its separate attachment control and size limit. Review pasted SQL/source and
job output before sharing it with your local model, as they can contain sensitive literals.

AI can suggest **Open [IDE tool]** buttons for all role-permitted features, including a DBA
page or a selected RAC session. Click a button to navigate on the conversation's original
connection. Suggestions never execute SQL, kill sessions, compile, copy data, deploy,
change accounts or publish to GitHub. Proposed SQL/PLSQL opens in a fresh worksheet;
execution retains the normal role, read-only, confirmation and transaction controls.
Object/table/routine navigation accepts standard unqualified identifiers on the selected
schema. For cross-schema or quoted names, ask for qualified SQL in a worksheet.

## Local setup

Run Strata with its existing model loaded. The default OpenAI-compatible API URL is
`http://127.0.0.1:8080/v1`, reached from the DataForge backend. Strata can also run on a
private LAN IP address and a different port. DataForge checks
`/health` and `/v1/models`. It never starts, reloads, reconfigures or downloads a model.
There is no cloud provider or remote-model fallback. Existing database features work
when Strata is absent or AI is disabled.

Administrators can configure it in **AI Assistant → Settings**:

1. Enter the **API URL**, ending in `/v1`, for localhost or a literal private LAN IP.
2. Keep the current API key, set/replace it, or choose to use no key. Existing key values
   are never returned to the browser. A replacement is submitted once and encrypted on
   the backend using `DATAFORGE_ENCRYPTION_KEY`.
3. Click **Test / Load models**. This checks Strata and lists its advertised models using
   the form's URL/key, without saving them or running inference.
4. Select a model and click **Save settings**. Changes apply to new requests immediately;
   active requests keep the configuration they started with. The Automatic option requires
   exactly one advertised model.

Settings persist in `data/ai-settings.json` and override environment URL/model values.
Keep the same encryption key across restarts. Saving an API key requires encryption;
without an encryption key, only nonsecret URL/model settings can be saved. Administrator
access is enforced server-side. Concurrent changes are rejected rather than overwritten.

Environment settings remain available as installation defaults. Add these to your private
`.env.local` and restart the backend when changing environment defaults:

```dotenv
DATAFORGE_AI_ENABLED=true
# Optional if /v1/models advertises exactly one model. Use the exact loaded model ID.
# DATAFORGE_STRATA_MODEL=your-loaded-model-id
# Required if your Strata service uses an API key: absolute path to its private key file.
# DATAFORGE_STRATA_API_KEY_FILE=C:/private/strata/api-key
```

The key file contains only the key and an optional trailing newline. Restrict its
filesystem permissions to the backend account. The environment key is read server-side. Saved/environment key values are never returned
to the browser, included in exports, or logged. With no saved key or environment key file configured,
requests omit Authorization, which supports a Strata install without API authentication.
An authenticated service will refuse such requests; DataForge does not bypass its auth.
`PIAGENT_LLM_MODEL`, `PIAGENT_LLM_API_KEY_FILE`, and `PIAGENT_LLM_BASE_URL` are accepted
as fallback settings for an existing PiAgent installation. DataForge-specific settings
win when no saved setting overrides them. API URLs support HTTP/HTTPS, a `/v1` path and
loopback/private IPv4 or IPv6 literals. Use a literal private IP for a LAN service; arbitrary
hostnames, public/cloud IPs, embedded credentials, query strings and redirects are refused.

Start DataForge for LAN use with the existing authentication and encryption secrets:

```powershell
$env:HOST = '0.0.0.0'
npm run dev:server
# Separate terminal:
npm run dev -- --host 0.0.0.0
```

Non-loopback startup still requires `DATAFORGE_AUTH_TOKEN` and
`DATAFORGE_ENCRYPTION_KEY`; see [security](security.md) and [credentials](credentials.md).
Click **Status** to retry after loading Strata or correcting configuration. If multiple
models are advertised, select one in **Settings**.

## Database assistance and documents

Select a connection and leave **Database evidence** enabled to let the assistant read
metadata using that Oracle account's privileges. Turn it off for general questions or
supplied-code analysis. The assistant can search objects, read source pages and routine
signatures, inspect columns/indexes/statistics, dependencies/callers, compilation errors,
Scheduler jobs/runs, cached SQL/plans, active sessions, waits and tablespace capacity.
Each answer exposes the actual evidence returned by these tools. Missing grants are
reported as unavailable with the Oracle error code. An empty result is not proof that
an object does not exist. Tools never read arbitrary application-table rows.

For a package document, open its editor and choose **AI · Explain / Document**, or choose
**Document an object** in the AI workspace and enter `SCHEMA.PACKAGE_NAME`. Editor
attachments include a snapshot of both specification and body, including unsaved edits.
The task asks for purpose, APIs/overloads, workflow, referenced tables, callers/jobs,
transactions, exceptions, security, examples, tests, source references and unknowns.
Stored source is read in pages; unusually large or wrapped packages can produce partial
coverage, which the assistant is instructed to disclose. Static dependencies alone do
not establish reads versus writes or resolve dynamic SQL. Use **Save .md** on the answer
to download the document, or **Export** to save the whole conversation as Markdown.
Mermaid diagrams are preserved as source in Markdown; they are not executed in the app.

Examples:

- “Document APP.BILLING_PKG, including each public routine and transaction effects.”
- “Review the attached package for exception handling and SQL injection.”
- “Investigate SQL_ID abc1234567890; inspect its cached plan and propose improvements.”
- “Why did NIGHTLY_PURGE fail? Show evidence and a diagnostic checklist.”
- “Create tests for the attached procedure, including nulls and rollback behavior.”
- “Draft a safe migration script with prechecks and explain any irreversible DDL.”

SQL/PLSQL code blocks have **Open in worksheet** after an answer completes. This creates
a new worksheet; it never replaces the current editor or executes code. The existing
server role, read-only, transaction and confirmation rules apply when the user runs it.
Generated code and business descriptions need review; model answers can be wrong.

## Limits and quality settings

### Strata statistics

The assistant header shows the loaded model's token context window and DataForge's
output cap. Each answer has **Strata details** with generation tokens/s, elapsed time,
prompt/output counts, prompt-cache reuse, time to first token, DataForge inference-queue
wait, prefill/decode timing, model rounds, tool calls and trimmed history messages.
The summary stays visible while streaming; expand it for the full breakdown.

Model context usage is the **latest round's prompt plus output tokens**, divided by
the capacity advertised in `/v1/models` or `/health`. The character-budget meter is
DataForge's separate serialized messages/tools limit; it is not a token estimate.
Each round includes the system prompt, retained conversation and available tools.
Totals sum reported usage across rounds, so repeated prompts count again and cached
tokens remain part of prompt tokens. Coverage counts identify partially reported totals.

DataForge requests streaming usage and reads Strata's final `usage` and llama.cpp-style
`timings`, including usage-only events after the answer finishes. Server timings take
priority for speed. If only output counts are available, a stream lasting at least
250 ms between its first and last generation events can show an explicitly approximate
rate; a buffered single-chunk response or delayed usage event cannot establish one.
Missing fields say **Not reported**;
stream chunks are never treated as tokens. First-token time includes prefill and any
queue inside Strata and can refer to reasoning or tool output. Elapsed time also includes
readiness checks, queue waits and database tools. Cancelled/failed rounds retain partial
statistics. These are statistics for the current DataForge request, with no polling of
other conversations or server request logs, no benchmark inference and no model reloads.

Provider field references: [Strata server](https://github.com/max-solo23/strata/blob/main/serve/server.py)
and [Strata API metadata documentation](https://github.com/Niko1221/Strata/blob/main/docs/DETAILS.md).

All provider requests across conversations are serialized, with at most eight queued
requests. A disconnected or cancelled request aborts local inference and interrupts
an in-flight Oracle call. Database calls use separate sessions, a 15-second call timeout,
bounded fetches and guaranteed release; worksheet transactions are never reused.

Defaults favor grounded, reproducible responses: temperature 0.15, low reasoning effort,
8,000 output tokens, ten model rounds, twelve tool calls, up to 300 source lines/page,
and up to 22,000 characters/result. The model must support streaming OpenAI-compatible
function calling. No automatic benchmarking or tuning of the Strata service is performed.

Optional backend settings (validated ranges):

| Setting | Default | Range |
| --- | --- | --- |
| `DATAFORGE_AI_MAX_OUTPUT_TOKENS` | 8000 | 512–16000 |
| `DATAFORGE_AI_TIMEOUT_MS` | 600000 | 10000–900000 |
| `DATAFORGE_AI_CONTEXT_CHARS` | 96000 | 16000–256000 |

Choose a context budget that fits the loaded model's context window, leaving room for
output and tokenization overhead. This is a character budget, not a token guarantee.
Old complete conversation turns are trimmed first. Long evidence is explicitly clipped;
ask narrower questions or document a package in sections if coverage is incomplete.
Token limits, early stream termination, errors and cancellation are labeled on answers.
Failed and cancelled turns are excluded from subsequent history. Token-limited answers are retained with an explicit incomplete label so you can ask to continue.

### Conversation history

Every AI panel has **History**, shared across AI tools for the signed-in workspace
account in the current browser. Submitted questions and AI replies are grouped into
conversations, newest first, with date, task, object name and originating view title.
Search questions, answers, tasks, objects or views; expand **View saved conversation**
to read a transcript. **Reopen conversation** restores its messages and latest task
and object, ready for a follow-up. Reopening never sends a request. Click **Ask** to
continue; new questions and replies stay in that conversation's history entry.

Follow-ups use the **current connection**. Reopening switches source and snapshot
attachments off so an unrelated tool's context is not attached automatically; select
fresh attachments if needed. A reminder identifies the current target and warns that
earlier answers and database evidence may be stale. Saved transcripts do not restore
raw source, snapshots, evidence, tool actions or statistics. The model receives the
usual bounded recent complete or output-limited exchanges, not the whole archive;
failed and cancelled answers remain readable but are excluded from model context.
**Reuse prompt** starts a fresh conversation with the latest question, task and object
in the composer, keeping the current connection and attachment selections. Older
prompt-only records remain reusable; answers from before this feature cannot be recovered.

History retains up to 100 question/reply exchanges within a 1,600,000-character text
budget across conversations. Older exchanges expire first, so an older conversation
may contain only its recent messages. Individual replies longer than 200,000 characters
are explicitly shortened and labeled incomplete in saved history; live answers and
exports from the live conversation retain their full text. Streaming text is saved
at most every half second and flushed on completion, Stop, panel close, target change
and page exit. Interrupted replies reopen as cancelled; inference is never restarted
automatically. Browser crashes may lose the most recent unsaved stream fragment.
Drafts and requests blocked by frontend validation are not saved.

History survives reloads and closing AI tabs. Attached source, raw view snapshots,
database evidence and application connection credentials are excluded, but **AI reply
text can quote sensitive database information**. Prompts and answers are saved as text;
do not include secrets. Use **Delete** for one saved conversation or **Clear history**
to remove this account's saved history from this browser. Deleted active exchanges
are not recreated when their responses finish. Starting a **New** conversation
does not clear history. Browser storage is local and unencrypted; account
separation in the UI is not a security boundary against someone with browser access.
Without a named workspace account, history belongs to this browser's local role.
It does not sync between browsers or devices. If storage is blocked or full, changes
remain in memory for the current page and the assistant reports that they were not saved.

Raw evidence stays in browser memory while its tab is open. Switching
connections starts a fresh conversation; older conversations require an explicit reopen.
Exports are explicit
local downloads. Source/tool data is transmitted only to the configured local/private LAN Strata service; its own logging
and retention settings remain the operator's responsibility. Never paste secrets.

Administrator, Developer and Viewer roles may use the fixed read-only metadata tools.
Analysts may ask general questions or supply text; server-side checks prevent database
metadata access for that role. Tools cannot execute model SQL, invoke application
routines, run EXPLAIN PLAN, query AWR/ASH, or call licensed tuning advisors. Tuning
snapshots are cumulative cached/live data, not historical workload measurements.

## Relationship to OracleDBPiAgent

This integration is informed by [OracleDBPiAgent](https://github.com/rammsguns/OracleDBPiAgent)
at commit `70bfc08a9b1cc9b14f8bbaa7eb4de3822e949077`: local-only Strata, serialized model
requests, bounded tools, source-aware documentation, explicit evidence limitations and
cached-plan tuning. DataForge implements these patterns natively with its existing
Express/Oracle connections and React editors; no separate PiAgent server, SDK or cloud
provider is required. PiAgent's two fixed Oracle 19c targets are not imported: the selected
DataForge connection and its privileges define the target. The old external Harness
provider wiring is replaced; `DATAFORGE_HARNESS_*` settings no longer enable it.

Database evidence requires a connected target. Reconnect idle connections explicitly; AI requests do not open them. Disconnecting while a request is gathering evidence invalidates subsequent reads, including a session still being acquired.

Changing a saved connection's target clears its AI conversation, including worksheet and object-editor assistants. Interrupted AI sessions are dropped from the shared pool. Valid saved AI settings override invalid environment defaults; if none are saved, administrators can correct them in Settings before AI is enabled.

## SQL proposal quality

The assistant is instructed to inspect relevant column types and key constraints before
proposing changes. Object descriptions include character-length semantics and primary,
unique and foreign-key constraints, with their enabled/validated and deferred status.
Inaccessible or clipped metadata remains a limitation, not proof of uniqueness.

SQL guidance emphasizes full CLOB values, stable ordering, nulls and associated
value/label pairs. JSON aggregation with CLOB output must identify its result-format
change before the SQL; callers expecting scalar or delimited text need an explicit
adaptation. Truncating values to fit an aggregate is not a lossless fix.

Parent/child rewrites should aggregate children before joining parent rows and
projecting scalar functions. ANY_VALUE requires exact-version support and evidence
that the group has a single intended value; MIN/MAX must not hide ambiguous parents.
Other joins still need uniqueness checks. Neither aggregation nor inline views
guarantee how often Oracle evaluates a function; such claims require runtime evidence.
After tool reads, a final review reminder repeats these constraints, including that
a disclaimer does not justify an unsupported invocation count or unchanged-result claim.

Reading source does not verify exact text equality. The assistant must have comparison
evidence for the exact original and proposed sections before claiming byte-for-byte,
verbatim or token equality, including in SQL comments. Without that comparison it
should describe preservation as the proposal's intent and state that exact text equality
was not verified. Token comparisons ignore formatting/comments; they establish neither
byte equality nor runtime equivalence. Both prompt sizes and the post-tool reminder
include this distinction.

These are model instructions, not a SQL correctness guarantee. Metadata inspection
does not execute or compile proposals. Review the actual SQL and use representative
long-value, null, escaping and cardinality tests before applying database changes.
