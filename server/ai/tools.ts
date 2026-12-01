import { AiConnectionUnavailable } from './connectionAccess.ts';
import type { ToolDefinition } from './strata.ts';
import { managementQueries } from '../dbaManagement.ts';

export type AiQuery = (sql: string, binds: Record<string, string | number>, maxRows: number) => Promise<Record<string, unknown>[]>;
const string = { type: 'string' };
const objectFields = { owner: { ...string, description: 'Schema, defaults to the selected connection schema. Preserve quoted case with double quotes.' }, name: { ...string, description: 'Exact unqualified object name.' } };
function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): ToolDefinition {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } };
}
export const AI_TOOLS: ToolDefinition[] = [
  tool('search_source', 'Locate a named routine or SQL fragment using a literal case-insensitive source search. Read the returned LINE with object_source startLine, then follow nextStartLine through the implementation.', { ...objectFields, part: { type: 'string', enum: ['PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY'] }, search: string, startLine: { type: 'integer', minimum: 1 } }, ['name', 'part', 'search']),
  tool('database_overview', 'Identify the selected Oracle database and visible schema object counts. No credentials.'),
  tool('find_objects', 'Search visible dictionary objects by name, not application rows. Use % as wildcard.', { owner: string, pattern: string, type: string }),
  tool('object_source', 'Read stored PL/SQL with line numbers. Fetch specification and body separately. Follow nextStartLine until complete before documenting a whole package. Wrapped source cannot be explained.', { ...objectFields, part: { type: 'string', enum: ['PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY'] }, startLine: { type: 'integer', minimum: 1 }, lines: { type: 'integer', minimum: 1, maximum: 300 } }, ['name', 'part']),
  tool('describe_object', 'Read columns, optimizer table statistics, indexes and routine signatures for an object.', objectFields, ['name']),
  tool('object_dependencies', 'Read outgoing dependencies and visible callers. Dictionary dependencies do not prove table reads versus writes; dynamic SQL may be missing.', objectFields, ['name']),
  tool('compilation_errors', 'Read compilation errors and warnings for an object.', objectFields, ['name']),
  tool('performance_snapshot', 'Read top cached SQL, active sessions, waits and tablespace capacity. Cumulative since cursor load, not an interval or historical AWR/ASH. Missing grants are explicit.'),
  tool('cached_plan', 'Read a cached cursor plan and per-cursor statistics by SQL_ID. Does not execute SQL or EXPLAIN PLAN.', { sqlId: { type: 'string', pattern: '^[0-9a-z]{13}$' } }, ['sqlId']),
  tool('scheduler_jobs', 'Read visible Scheduler job definitions and recent run outcomes for the named job or % pattern.', { owner: string, pattern: string }),
  tool('session_details', 'Read one live RAC session, its active SQL, cached plan and cumulative waits. Always supply instance, SID and serial together from the view snapshot or fresh evidence. A recycled/disconnected session is reported as stale.', { instance: { type: 'integer', minimum: 1 }, sid: { type: 'integer', minimum: 1 }, serial: { type: 'integer', minimum: 0 } }, ['instance', 'sid', 'serial']),
  tool('dba_catalog', 'Read one DBA Manager section: instance, database, parameters, memory, SGA/PGA, storage/files, resource limits, backup/recovery, Data Pump, Scheduler, roles/grants, etc. Existing advisor task metadata only; never runs licensed advisors. Missing privileges are explicit.', { section: { type: 'string', enum: Object.keys(managementQueries) } }, ['section']),
];

export function aiDatabaseTools(role: string): ToolDefinition[] {
  return AI_TOOLS.filter(tool => ['Administrator', 'Developer'].includes(role) || !['session_details', 'dba_catalog', 'performance_snapshot'].includes(tool.function.name));
}

function identifier(value: unknown, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 130 || /[\x00-\x1f]/.test(value)) throw new Error('Supply a valid Oracle object name.');
  const name = value.trim();
  return name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name.toUpperCase();
}
function pattern(value: unknown): string {
  if (value === undefined) return '%';
  if (typeof value !== 'string' || value.length > 128) throw new Error('Search pattern is too long.');
  return value.toUpperCase();
}

/** SQL comes exclusively from this catalog. Model output is never executable SQL. */
export async function runAiTool(name: string, args: Record<string, unknown>, schema: string, query: AiQuery): Promise<unknown> {
  if (!AI_TOOLS.some(tool => tool.function.name === name)) throw new Error('Unknown AI tool.');
  const owner = identifier(args.owner, schema);
  const object = () => identifier(args.name);
  const rows = async (label: string, sql: string, binds: Record<string, string | number> = {}, limit = 60) => {
    try {
      const result = await query(sql, binds, limit + 1);
      return { evidence: label, rows: result.slice(0, limit), truncated: result.length > limit };
    } catch (error) {
      // Do not turn missing privileges into a misleading empty success, or echo SQL/credentials.
      if (error instanceof AiConnectionUnavailable) return { evidence: label, unavailable: true, error: error.message };
      const code = /ORA-\d{5}/.exec(String((error as Error).message))?.[0];
      return { evidence: label, unavailable: true, error: code ?? 'Database evidence unavailable' };
    }
  };
  const binds = () => ({ owner, name: object() });
  switch (name) {
    case 'dba_catalog': {
      if (typeof args.section !== 'string' || !Object.hasOwn(managementQueries, args.section)) throw new Error('Choose a supported DBA section.');
      return { capturedAt: new Date().toISOString(), section: args.section, result: await rows(`DBA Manager / ${args.section}`, managementQueries[args.section as keyof typeof managementQueries], {}, 60) };
    }
    case 'session_details': {
      if (!['instance', 'sid', 'serial'].every(key => Number.isSafeInteger(args[key]) && Number(args[key]) >= (key === 'serial' ? 0 : 1))) throw new Error('Supply a valid instance, SID and serial.');
      const identity = { instance: Number(args.instance), sid: Number(args.sid), serial: Number(args.serial) };
      const match = "s.inst_id = :instance AND s.sid = :sid AND s.serial# = :serial AND s.type = 'USER'";
      const session = await rows('GV$SESSION exact session identity', `SELECT s.inst_id, s.sid, s.serial#, s.username, s.status, s.sql_id, s.sql_child_number, s.prev_sql_id, s.event, s.wait_class, s.state, s.seconds_in_wait, s.blocking_instance, s.blocking_session, s.module, s.action FROM gv$session s WHERE ${match}`, identity, 1);
      if (!session.rows?.length) return { capturedAt: new Date().toISOString(), session, stale: !session.unavailable, detail: 'No current session evidence; it may have disconnected or privileges may be missing.' };
      return { capturedAt: new Date().toISOString(), session,
        sql: await rows('GV$SQL current cached cursor; cumulative totals', `SELECT q.sql_id, q.child_number, q.sql_text, q.executions, q.elapsed_time, q.cpu_time, q.buffer_gets, q.disk_reads FROM gv$sql q JOIN gv$session s ON q.inst_id = s.inst_id AND q.sql_id = s.sql_id AND q.child_number = s.sql_child_number WHERE ${match} AND s.status = 'ACTIVE'`, identity, 1),
        plan: await rows('GV$SQL_PLAN current cached estimates', `SELECT p.id, p.parent_id, p.operation, p.options, p.object_owner, p.object_name, p.cardinality, p.cost, p.access_predicates, p.filter_predicates FROM gv$sql_plan p JOIN gv$session s ON p.inst_id = s.inst_id AND p.sql_id = s.sql_id AND p.child_number = s.sql_child_number WHERE ${match} AND s.status = 'ACTIVE' ORDER BY p.id`, identity, 100),
        waits: await rows('GV$SESSION_EVENT cumulative since session start', `SELECT e.event, e.wait_class, e.total_waits, e.time_waited_micro FROM gv$session_event e JOIN gv$session s ON e.inst_id = s.inst_id AND e.sid = s.sid WHERE ${match} ORDER BY e.time_waited_micro DESC`, identity, 30),
      };
    }
    case 'database_overview': return {
      identity: await rows('SYS_CONTEXT / V$VERSION', "SELECT SYS_CONTEXT('USERENV','DB_NAME') AS DB_NAME, SYS_CONTEXT('USERENV','CON_NAME') AS CON_NAME, SYS_CONTEXT('USERENV','SESSION_USER') AS SESSION_USER, SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM dual"),
      version: await rows('V$VERSION', 'SELECT banner FROM v$version', {}, 5),
      objects: await rows('ALL_OBJECTS', 'SELECT object_type, status, COUNT(*) AS OBJECT_COUNT FROM all_objects WHERE owner = :owner GROUP BY object_type, status ORDER BY object_type', { owner }),
    };
    case 'find_objects': return rows('ALL_OBJECTS', "SELECT owner, object_name, object_type, status, TO_CHAR(last_ddl_time,'YYYY-MM-DD HH24:MI:SS') AS LAST_DDL_TIME FROM all_objects WHERE owner = :owner AND UPPER(object_name) LIKE :pattern AND (:type = '%' OR object_type = :type) ORDER BY object_name, object_type", { owner, pattern: pattern(args.pattern), type: pattern(args.type) }, 100);
    case 'search_source': {
      if (!['PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY'].includes(String(args.part))) throw new Error('Invalid source part.');
      if (typeof args.search !== 'string' || !args.search.trim() || args.search.length > 200) throw new Error('Supply a source search of 1–200 characters.');
      const start = args.startLine ?? 1;
      if (!Number.isSafeInteger(start) || Number(start) < 1) throw new Error('Invalid source page.');
      const result = await rows('ALL_SOURCE literal search', 'SELECT type, line, text FROM all_source WHERE owner = :owner AND name = :name AND type = :part AND line >= :startLine AND INSTR(LOWER(text), LOWER(:search)) > 0 ORDER BY line', { ...binds(), part: String(args.part), startLine: Number(start), search: args.search }, 40);
      return { ...result, owner, name: object(), part: args.part, nextStartLine: result.truncated && result.rows?.length ? Number(result.rows.at(-1)?.LINE) + 1 : null };
    }
    case 'object_source': {
      if (!['PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY'].includes(String(args.part))) throw new Error('Invalid source part.');
      const start = args.startLine ?? 1, count = args.lines ?? 300;
      if (!Number.isInteger(start) || Number(start) < 1 || !Number.isInteger(count) || Number(count) < 1 || Number(count) > 300) throw new Error('Invalid source page.');
      const result = await rows('ALL_SOURCE', 'SELECT type, line, text FROM all_source WHERE owner = :owner AND name = :name AND type = :part AND line >= :startLine ORDER BY line', { ...binds(), part: String(args.part), startLine: Number(start) }, Number(count));
      return { ...result, owner, name: object(), part: args.part, nextStartLine: result.truncated && result.rows?.length ? Number(result.rows.at(-1)?.LINE) + 1 : null };
    }
    case 'describe_object': return {
      columns: await rows('ALL_TAB_COLUMNS', 'SELECT column_name, data_type, data_length, char_length, char_used, data_precision, data_scale, nullable FROM all_tab_columns WHERE owner = :owner AND table_name = :name ORDER BY column_id', binds(), 150),
      constraints: await rows('ALL_CONSTRAINTS / ALL_CONS_COLUMNS', "SELECT c.constraint_name, c.constraint_type, c.status, c.validated, c.deferrable, c.deferred, c.r_owner, c.r_constraint_name, c.delete_rule, cc.column_name, cc.position FROM all_constraints c LEFT JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name WHERE c.owner = :owner AND c.table_name = :name AND c.constraint_type IN ('P', 'U', 'R') ORDER BY c.constraint_name, cc.position", binds(), 150),
      statistics: await rows('ALL_TABLES', 'SELECT num_rows, blocks, avg_row_len, TO_CHAR(last_analyzed,\'YYYY-MM-DD HH24:MI:SS\') AS LAST_ANALYZED FROM all_tables WHERE owner = :owner AND table_name = :name', binds()),
      indexes: await rows('ALL_INDEXES / ALL_IND_COLUMNS', 'SELECT i.index_name, i.uniqueness, i.status, i.distinct_keys, i.clustering_factor, c.column_name, c.column_position FROM all_indexes i LEFT JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name WHERE i.table_owner = :owner AND i.table_name = :name ORDER BY i.index_name, c.column_position', binds(), 100),
      arguments: await rows('ALL_ARGUMENTS', 'SELECT package_name, object_name, overload, subprogram_id, argument_name, position, sequence, in_out, data_type, type_owner, type_name, defaulted FROM all_arguments WHERE owner = :owner AND (package_name = :name OR (package_name IS NULL AND object_name = :name)) ORDER BY subprogram_id, sequence', binds(), 200),
    };
    case 'object_dependencies': return {
      references: await rows('ALL_DEPENDENCIES outgoing', 'SELECT type, referenced_owner, referenced_name, referenced_type, dependency_type FROM all_dependencies WHERE owner = :owner AND name = :name ORDER BY referenced_owner, referenced_name', binds(), 100),
      callers: await rows('ALL_DEPENDENCIES incoming', 'SELECT owner, name, type, dependency_type FROM all_dependencies WHERE referenced_owner = :owner AND referenced_name = :name ORDER BY owner, name', binds(), 100),
    };
    case 'compilation_errors': return rows('ALL_ERRORS', 'SELECT type, sequence, line, position, text, attribute FROM all_errors WHERE owner = :owner AND name = :name ORDER BY type, sequence', binds(), 100);
    case 'scheduler_jobs': return {
      jobs: await rows('ALL_SCHEDULER_JOBS', 'SELECT owner, job_name, job_type, job_action, enabled, state, repeat_interval, failure_count FROM all_scheduler_jobs WHERE owner = :owner AND UPPER(job_name) LIKE :pattern ORDER BY job_name', { owner, pattern: pattern(args.pattern) }),
      runs: await rows('ALL_SCHEDULER_JOB_RUN_DETAILS', "SELECT owner, job_name, status, error#, TO_CHAR(actual_start_date,'YYYY-MM-DD HH24:MI:SS TZH:TZM') AS STARTED, additional_info FROM all_scheduler_job_run_details WHERE owner = :owner AND UPPER(job_name) LIKE :pattern ORDER BY log_date DESC", { owner, pattern: pattern(args.pattern) }, 30),
    };
    case 'performance_snapshot': return {
      topSql: await rows('V$SQLSTATS cumulative, highest elapsed first', 'SELECT sql_id, plan_hash_value, executions, ROUND(elapsed_time/1000000,3) AS ELAPSED_SECONDS, ROUND(cpu_time/1000000,3) AS CPU_SECONDS, buffer_gets, disk_reads, rows_processed, sql_text FROM v$sqlstats ORDER BY elapsed_time DESC', {}, 15),
      sessions: await rows('V$SESSION active user sessions', "SELECT sid, serial#, username, status, sql_id, event, wait_class, seconds_in_wait, blocking_session FROM v$session WHERE type = 'USER' AND status = 'ACTIVE' ORDER BY seconds_in_wait DESC", {}, 30),
      waits: await rows('V$SYSTEM_EVENT cumulative', "SELECT event, wait_class, total_waits, time_waited_micro FROM v$system_event WHERE wait_class <> 'Idle' ORDER BY time_waited_micro DESC", {}, 15),
      space: await rows('DBA_TABLESPACE_USAGE_METRICS', 'SELECT tablespace_name, used_space AS USED_BLOCKS, tablespace_size AS SIZE_BLOCKS, used_percent FROM dba_tablespace_usage_metrics ORDER BY used_percent DESC', {}, 30),
    };
    case 'cached_plan': {
      const sqlId = String(args.sqlId ?? ''); if (!/^[0-9a-z]{13}$/.test(sqlId)) throw new Error('Invalid SQL_ID.');
      return {
        plan: await rows('V$SQL_PLAN cached estimates, not actual row counts', 'SELECT child_number, plan_hash_value, id, parent_id, operation, options, object_owner, object_name, cardinality, cost, access_predicates, filter_predicates FROM v$sql_plan WHERE sql_id = :sqlId ORDER BY child_number, id', { sqlId }, 180),
        cursors: await rows('V$SQL cumulative cursor statistics', 'SELECT sql_id, child_number, plan_hash_value, executions, elapsed_time, cpu_time, buffer_gets, disk_reads, rows_processed, sql_text FROM v$sql WHERE sql_id = :sqlId ORDER BY child_number', { sqlId }, 20),
      };
    }
  }
}

/** Keep each result JSON valid and make every clipping decision visible. */
export function boundToolResult(value: unknown, maxChars = 22000): string {
  const text = JSON.stringify(value);
  if (text.length <= maxChars) return text;
  // Preserve whole source lines and a usable continuation when clipping a page.
  const source = value as { evidence?: string; rows?: Record<string, unknown>[]; nextStartLine?: number | null } | null;
  if (source?.evidence?.startsWith('ALL_SOURCE') && Array.isArray(source.rows)) {
    for (let count = source.rows.length - 1; count >= 0; count--) {
      const page = { ...source, rows: source.rows.slice(0, count), truncated: true, nextStartLine: Number(source.rows[count].LINE) };
      const encoded = JSON.stringify(page);
      if (encoded.length <= maxChars) return encoded;
    }
  }
  const warning = 'Partial evidence excerpt. Narrow the request or fetch a smaller source page.';
  let low = 0, high = Math.min(text.length, maxChars);
  const wrap = (end: number) => JSON.stringify({ truncated: true, warning, excerpt: text.slice(0, end) });
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (wrap(middle).length <= maxChars) low = middle; else high = middle - 1;
  }
  return wrap(low);
}
