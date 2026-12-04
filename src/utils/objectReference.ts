import { ORACLE_EDITOR_FUNCTIONS, ORACLE_EDITOR_KEYWORDS, ORACLE_PLSQL_ONLY_RESERVED_WORDS, ORACLE_SQL_RESERVED_WORDS } from './oracleIdentifiers';
import { isWorksheetPlsql, maskWorksheetSql, statementRanges } from './worksheetStatement';

export interface ObjectReference {
  parts: string[];
  text: string;
  routine?: boolean;
  offset?: number;
  objectType?: string;
}

const identifier = String.raw`(?:"(?:[^"\r\n]|"")+"|[A-Za-z][A-Za-z0-9_$#]*)`;
const reference = new RegExp(`(?<![\\w$#.:@"])${identifier}(?:\\s*\\.\\s*${identifier})*`, 'g');
const identifiers = new RegExp(identifier, 'g');
const syntaxKeywords = new Set([
  ...ORACLE_EDITOR_KEYWORDS.filter(word => word !== 'TYPE'),
  ...`APPLY BODY CONNECT_BY_ISCYCLE CONNECT_BY_ISLEAF FILTER FOLLOWING GROUPS KEEP LAST LATERAL
  MATCH_RECOGNIZE MODEL NATURAL NEXT NULLS PIVOT PRECEDING QUALIFY RANGE TIES UNBOUNDED UNPIVOT
  WINDOW WITHIN`.split(/\s+/),
]);
const builtinCalls = new Set([
  ...ORACLE_EDITOR_FUNCTIONS,
  ...`ACOS ANY_VALUE APPROX_COUNT_DISTINCT ASIN ATAN ATAN2 BITAND CARDINALITY CHR COLLECT CORR COS
  COVAR_POP COVAR_SAMP CUME_DIST EXP FIRST_VALUE INITCAP JSON_ARRAY JSON_ARRAYAGG JSON_EXISTS
  JSON_OBJECT JSON_OBJECTAGG JSON_QUERY JSON_TABLE JSON_VALUE LAST_VALUE LN LOG LPAD LTRIM MEDIAN
  NTH_VALUE NTILE NULLIF PERCENT_RANK PERCENTILE_CONT PERCENTILE_DISC POWER REGEXP_COUNT REGEXP_INSTR
  REGEXP_LIKE REGEXP_REPLACE REGEXP_SUBSTR REPLACE RPAD RTRIM SIGN SIN SQRT STDDEV STDDEV_POP
  STDDEV_SAMP SYS_CONTEXT SYS_GUID TAN TO_CLOB TO_TIMESTAMP TRANSLATE TRIM VALIDATE_CONVERSION
  VAR_POP VAR_SAMP VARIANCE XMLAGG XMLELEMENT XMLTABLE`.split(/\s+/),
]);
const builtinsWithoutArguments = new Set(`CURRENT_DATE CURRENT_TIMESTAMP DBTIMEZONE LOCALTIMESTAMP SESSIONTIMEZONE SQLCODE SQLERRM SYSTIMESTAMP`.split(/\s+/));

const contextToken = new RegExp(`${identifier}|[(),.;%]|\\S`, 'g');
const sqlStarts = /^(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CALL|EXEC|EXECUTE|CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE|LOCK|ANALYZE|FLASHBACK|EXPLAIN)$/;
const sqlCommands = /^(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CALL)$/;
const ddlTarget = /^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?(?:UNIQUE\s+|BITMAP\s+|PUBLIC\s+|FORCE\s+)?|(?:ALTER|DROP|TRUNCATE|LOCK|ANALYZE|FLASHBACK)\s+(?:PUBLIC\s+)?|COMMENT\s+ON\s+)(MATERIALIZED\s+VIEW|TABLE|VIEW|SEQUENCE|SYNONYM|INDEX|PACKAGE|FUNCTION|PROCEDURE|TRIGGER|TYPE)(?:\s+BODY)?\s+$/i;
const sourceHeader = new RegExp(`^(?:CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:NON)?EDITIONABLE\\s+)?)?(PACKAGE|TYPE|PROCEDURE|FUNCTION|TRIGGER)\\s+(?:BODY\\s+)?(${identifier}(?:\\s*\\.\\s*${identifier})?)`, 'i');
const closingNamePattern = new RegExp(`^\\s*(?:(${identifier})\\s*)?;`);
const expressionStart = /^(?:[,(=+*/<>!~^|:-]|SELECT|DISTINCT|ALL|WHERE|AND|OR|NOT|ON|HAVING|WHEN|THEN|ELSE|IF|ELSIF|WHILE|BY|RETURN|VALUES|BEGIN|LOOP|;)$/;
const normalizeName = (name: string) => name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toUpperCase();

function referenceContext(statement: string, offset: number, end: number, plsql: boolean, parts: string[]): 'routine' | 'object' | { objectType: string; routine?: true; publicSynonym?: true } | undefined {
  const head = statement.match(/^(?:\(\s*)*([A-Za-z][\w$#]*)/)?.[1].toUpperCase();
  if (!plsql && (!head || !sqlStarts.test(head))) return;

  const prefix = statement.slice(0, offset);
  const suffix = statement.slice(end);
  const header = sourceHeader.exec(statement);
  const scope = plsql ? scanPlsql(statement, offset) : undefined;
  if (scope?.root.end !== undefined) return;
  const queries = [{ command: '', fromList: false }];
  let previous = '';

  for (const match of prefix.matchAll(contextToken)) {
    const token = match[0].toUpperCase();
    const query = queries.at(-1)!;
    if (token === '(') queries.push({ command: '', fromList: false });
    else if (token === ')' && queries.length > 1) queries.pop();
    else if (token === ';') {
      query.command = '';
      query.fromList = false;
    } else if (sqlCommands.test(token) && previous !== 'FOR' && previous !== '.') {
      query.command = token;
      query.fromList = false;
    } else if ((token === 'FROM' && /^(?:SELECT|DELETE)$/.test(query.command)) ||
               (token === 'JOIN' && query.command === 'SELECT')) query.fromList = true;
    else if (/^(?:WHERE|GROUP|HAVING|ORDER|CONNECT|START|MODEL|QUALIFY|UNION|INTERSECT|MINUS|OFFSET|FETCH|RETURNING|SET)$/.test(token)) {
      query.fromList = false;
    }
    previous = token;
  }
  const expected = ddlTarget.exec(prefix)?.[1].toUpperCase().replace(/\s+/g, ' ');
  if (expected) {
    if (plsql && /^(?:PROCEDURE|FUNCTION)$/.test(previous)) return { objectType: expected, routine: true };
    if (expected === 'SYNONYM' && /\bPUBLIC\s+SYNONYM\s+$/i.test(prefix)) return { objectType: expected, publicSynonym: true };
    return { objectType: expected };
  }
  if ((plsql && /^(?:PROCEDURE|FUNCTION)$/.test(previous)) || previous === 'CALL' ||
      (/^EXEC(?:UTE)?$/.test(head ?? '') && previous === head)) return 'routine';

  const { command, fromList } = queries.at(-1)!;
  if (fromList && /^(?:FROM|JOIN|,)$/.test(previous)) return 'object';
  if ((command === 'UPDATE' && previous === 'UPDATE') ||
      (command === 'DELETE' && previous === 'DELETE') ||
      (command === 'INSERT' && /^(?:INTO|INSERT)$/.test(previous)) ||
      (command === 'MERGE' && /^(?:INTO|USING)$/.test(previous))) return 'object';

  if (previous === 'REFERENCES' && head === 'CREATE') return 'object';
  if (previous === 'ON' && /^(?:GRANT|REVOKE)$/.test(head ?? '')) return 'object';
  if (header && offset === header[0].length - header[2].length) return 'object';

  if (plsql && (parts.length > 1 ? /^\s*%\s*(?:TYPE|ROWTYPE)\b/i : /^\s*%\s*ROWTYPE\b/i).test(suffix)) return 'object';
  if (parts.length > 1 && /^(?:NEXTVAL|CURRVAL)$/i.test(parts.at(-1)!) && (command || plsql)) return 'object';
  if (/^\s*\(/.test(suffix) && (plsql || queries.some(query => query.command)) && expressionStart.test(previous)) return 'routine';
  if (scope?.current.started && /^(?:BEGIN|THEN|ELSE|LOOP|;)$/i.test(previous) && /^\s*;/.test(suffix)) return 'routine';
}

/** Oracle folds unquoted identifiers to uppercase and uses quoted names exactly as typed. */
export function objectReferenceAt(sql: string, offset: number, worksheet: boolean): ObjectReference | undefined {
  const code = maskWorksheetSql(sql, true, worksheet, true);
  for (const match of code.matchAll(reference)) {
    const start = match.index;
    const end = start + match[0].length;
    if (offset < start) return;
    if (offset > end) continue;
    const parts = Array.from(match[0].matchAll(identifiers));
    if (parts.length > 3 || /^\s*@/.test(code.slice(end))) return;
    if (!parts.some(part => offset >= start + part.index && offset <= start + part.index + part[0].length)) return;
    const bareNames = parts.flatMap(([name]) => name.startsWith('"') ? [] : [name.toUpperCase()]);
    if (bareNames.some(name => ORACLE_SQL_RESERVED_WORDS.has(name))) return;
    const [bareName] = bareNames;
    if (parts.length === 1 && bareName && (syntaxKeywords.has(bareName) || builtinsWithoutArguments.has(bareName) ||
        (builtinCalls.has(bareName) && /^\s*\(/.test(code.slice(end))))) return;
    const contentStart = code.search(/\S/);
    const rawSource = !worksheet && contentStart >= 0 && sourceHeader.test(code.slice(contentStart));
    const range = rawSource ? { start: contentStart, end: code.length } :
      statementRanges(sql).find(range => start >= range.start && end <= range.end);
    if (!range) return;
    const statement = code.slice(range.start, range.end);
    const plsql = rawSource || isWorksheetPlsql(statement);
    if (plsql && bareNames.some(name => ORACLE_PLSQL_ONLY_RESERVED_WORDS.has(name))) return;
    const names = parts.map(([name]) => normalizeName(name));
    const kind = referenceContext(statement, start - range.start, end - range.start, plsql, parts.map(([name]) => name));
    if (!kind) return;
    const anchoredColumn = plsql && /^\s*%\s*TYPE\b/i.test(code.slice(end));
    if (names.length > 1 && (anchoredColumn || /^(?:NEXTVAL|CURRVAL)$/i.test(parts.at(-1)![0]))) names.pop();
    const target = typeof kind === 'object' ? kind : undefined;
    if (target?.publicSynonym && names.length === 1) names.unshift('PUBLIC');
    return { parts: names, text: sql.slice(start, end),
      ...(kind === 'routine' || target?.routine ? { routine: true, offset: start } : {}),
      ...(target && { objectType: target.objectType }) };
  }
}

const declarationName = new RegExp(`^\\s+(${identifier}(?:\\s*\\.\\s*${identifier})?)`);

interface PlsqlScope {
  parent?: PlsqlScope;
  start: number;
  end?: number;
  started: boolean;
  routines: RoutineDeclaration[];
  standalone?: boolean;
}

interface RoutineDeclaration {
  names: string[];
  offset: number;
  implemented: boolean;
  standalone: boolean;
}

/** Track declarations and executable blocks together so lookup and hit-testing use the same scope boundaries. */
function scanPlsql(code: string, stop = code.length) {
  const root: PlsqlScope = { start: 0, started: false, routines: [] };
  const scopes = [root];
  let current = root;
  const header = sourceHeader.exec(code);
  const standaloneOffset = header && /^(?:FUNCTION|PROCEDURE)$/i.test(header[1]) ? header[0].length - header[2].length : -1;
  let parens = 0;
  const cases: PlsqlScope[] = [];
  let skipTo = 0;
  let previous = '';
  const push = (start: number, started: boolean, standalone = false) => {
    current = { parent: current, start, started, routines: [], standalone };
    scopes.push(current);
  };
  for (const match of code.matchAll(contextToken)) {
    const start = match.index;
    if (start >= stop) break;
    if (start < skipTo) continue;
    const token = match[0].toUpperCase();
    const after = start + match[0].length;
    if (token === '(') parens++;
    else if (token === ')') parens = Math.max(0, parens - 1);
    else if (token === 'CASE' && previous !== 'END') cases.push(current);
    else if (!parens && !current.started && /^(?:PROCEDURE|FUNCTION)$/.test(token)) {
      const name = declarationName.exec(code.slice(after));
      if (name) {
        const at = after + name[0].length;
        const offset = at - name[1].length;
        const names = Array.from(name[1].matchAll(identifiers), ([part]) => normalizeName(part));
        let depth = 0;
        for (const item of code.slice(at).matchAll(contextToken)) {
          if (item[0] === '(') depth++;
          else if (item[0] === ')') depth--;
          else if (!depth && /^(?:IS|AS|;)$/i.test(item[0])) {
            const ending = at + item.index + item[0].length;
            const implemented = item[0] !== ';';
            const standalone = offset === standaloneOffset;
            current.routines.push({ names, offset, implemented, standalone });
            skipTo = ending;
            if (implemented && ending <= stop) {
              const external = /^\s*LANGUAGE\b[^;]*;/i.exec(code.slice(ending));
              if (external) {
                skipTo += external[0].length;
                if (standalone && skipTo <= stop) root.end = skipTo;
              } else push(ending, false, standalone);
            }
            break;
          }
        }
      }
    } else if (!parens && token === 'DECLARE' && current.started) push(start, false);
    else if (!parens && token === 'BEGIN') {
      if (current.started) push(start, true);
      else current.started = true;
    } else if (token === 'END') {
      if (cases.at(-1) === current) cases.pop();
      else if (!parens) {
        const closing = closingNamePattern.exec(code.slice(after));
        const end = closing && after + closing[0].length;
        if (closing && end && end <= stop && !/^(?:IF|LOOP|CASE)$/i.test(closing[1] ?? '')) {
          current.end = end;
          skipTo = end;
          if (current.standalone) root.end = end;
          if (current.parent) current = current.parent;
        }
      }
    }
    if (root.end !== undefined) break;
    previous = token;
  }
  return { root, current, scopes };
}

export function packageRoutineOffset(source: string, member: string) {
  const masked = maskWorksheetSql(source, true, false, true);
  const code = masked.trimStart();
  const { root } = scanPlsql(code);
  const matching = root.routines.filter(routine => routine.names.length === 1 && routine.names[0] === member);
  const routine = matching.find(item => item.implemented) ?? matching[0];
  if (routine) return masked.length - code.length + routine.offset;
}

export function localRoutineOffset(source: string, reference: ObjectReference, worksheet: boolean) {
  if (reference.offset === undefined) return;
  const code = maskWorksheetSql(source, true, worksheet, true);
  const start = code.search(/\S/);
  const ranges = !worksheet && start >= 0 && sourceHeader.test(code.slice(start)) ? [{ start, end: code.length }] : statementRanges(source);
  const [member, qualifier, owner] = [...reference.parts].reverse();
  const call = ranges.find(range => reference.offset! >= range.start && reference.offset! < range.end);
  const scopes = call ? [call, ...ranges.filter(range => range !== call)] : ranges;
  for (const range of scopes) {
    const text = code.slice(range.start, range.end);
    const header = sourceHeader.exec(text);
    const unit = header ? Array.from(header[2].matchAll(identifiers), ([name]) => normalizeName(name)) : [];
    const packageUnit = header?.[1].toUpperCase() === 'PACKAGE';
    if (!header && (range !== call || !isWorksheetPlsql(text))) continue;
    const { root, scopes: declarations } = scanPlsql(text);
    const callOffset = reference.offset - range.start;
    let scope: PlsqlScope | undefined = !qualifier && range === call
      ? declarations.reverse().find(item => item.start <= callOffset && (item.end === undefined || callOffset < item.end)) : root;
    for (; scope; scope = scope.parent) {
      const matching = scope.routines.filter(routine => {
        if (routine.names.at(-1) !== member) return false;
        if (routine.standalone) return !owner && (!qualifier || unit.length === 2 && unit[0] === qualifier);
        if (!qualifier) return range === call && routine.names.length === 1;
        return packageUnit && scope === root && qualifier === unit.at(-1) && (!owner || unit.length === 2 && owner === unit[0]);
      });
      if (scope !== root || !packageUnit && range === call) {
        if (!matching.some(routine => routine.offset <= callOffset)) continue;
      }
      const implementation = matching.find(routine => routine.implemented);
      if (implementation) return range.start + implementation.offset;
      if (matching.length && scope !== root) return;
    }
  }
}
