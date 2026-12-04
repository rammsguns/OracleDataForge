import { ORACLE_EDITOR_FUNCTIONS, ORACLE_EDITOR_KEYWORDS, ORACLE_PLSQL_ONLY_RESERVED_WORDS, ORACLE_SQL_RESERVED_WORDS } from './oracleIdentifiers';
import { isWorksheetPlsql, maskWorksheetSql, statementRanges } from './worksheetStatement';

export interface ObjectReference {
  parts: string[];
  text: string;
  routine?: boolean;
  offset?: number;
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
const ddlTarget = /^(?:TABLE|VIEW|SEQUENCE|SYNONYM|INDEX|PACKAGE|FUNCTION|PROCEDURE|TRIGGER|TYPE|REFERENCES)$/;
const sourceHeader = new RegExp(`^(?:CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:NON)?EDITIONABLE\\s+)?)?(PACKAGE|TYPE|PROCEDURE|FUNCTION|TRIGGER)\\s+(?:BODY\\s+)?(${identifier}(?:\\s*\\.\\s*${identifier})?)`, 'i');
const closingNamePattern = new RegExp(`^\\s*(?:(${identifier})\\s*)?;`);
const expressionStart = /^(?:[,(=+*/<>!~^|:-]|SELECT|DISTINCT|ALL|WHERE|AND|OR|NOT|ON|HAVING|WHEN|THEN|ELSE|BY|RETURN|VALUES|BEGIN|LOOP|;)$/;
const normalizeName = (name: string) => name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toUpperCase();

function referenceContext(statement: string, offset: number, end: number, plsql: boolean, parts: string[]): 'routine' | 'object' | undefined {
  const head = statement.match(/^(?:\(\s*)*([A-Za-z][\w$#]*)/)?.[1].toUpperCase();
  if (!plsql && (!head || !sqlStarts.test(head))) return;

  const prefix = statement.slice(0, offset);
  const suffix = statement.slice(end);
  const header = sourceHeader.exec(statement);
  const headerKind = header?.[1].toUpperCase();
  const sourceName = header && normalizeName(Array.from(header[2].matchAll(identifiers)).at(-1)![0]);
  const packageOrType = headerKind === 'PACKAGE' || headerKind === 'TYPE';
  const queries = [{ command: '', fromList: false }];
  let previous = '';
  let beginDepth = 0;
  let caseDepth = 0;
  let localRoutine: 'declaration' | 'body' | undefined;
  let sourceEnded = false;
  let closingBlock = false;

  for (const match of prefix.matchAll(contextToken)) {
    const token = match[0].toUpperCase();
    const query = queries.at(-1)!;
    if (token === '(') queries.push({ command: '', fromList: false });
    else if (token === ')' && queries.length > 1) queries.pop();
    else if (token === ';') {
      query.command = '';
      query.fromList = false;
      if (closingBlock && beginDepth === 0) sourceEnded = true;
      if (localRoutine === 'declaration') localRoutine = undefined;
      closingBlock = false;
    } else if (plsql && queries.length === 1 && beginDepth === 0 &&
               (token === 'PROCEDURE' || token === 'FUNCTION') && match.index >= (header?.[0].length ?? 0)) {
      localRoutine = 'declaration';
    } else if (localRoutine === 'declaration' && queries.length === 1 && (token === 'IS' || token === 'AS')) {
      localRoutine = 'body';
    } else if (plsql && token === 'BEGIN') beginDepth++;
    else if (token === 'CASE' && previous !== 'END') caseDepth++;
    else if (plsql && token === 'END' && queries.length === 1) {
      const closingName = closingNamePattern.exec(statement.slice(match.index + match[0].length));
      if (caseDepth) caseDepth--;
      else if (closingName && !/^(?:IF|LOOP|CASE)$/i.test(closingName[1] ?? '')) {
        const wasInBody = beginDepth > 0;
        if (beginDepth > 0) beginDepth--;
        const closesNamedSource = closingName[1] && normalizeName(closingName[1]) === sourceName;
        closingBlock = !localRoutine || Boolean(closesNamedSource) || (packageOrType && !wasInBody);
        if (beginDepth === 0) localRoutine = undefined;
      }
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
  if (sourceEnded) return;
  if ((plsql && /^(?:PROCEDURE|FUNCTION)$/.test(previous)) || previous === 'CALL' ||
      (/^EXEC(?:UTE)?$/.test(head ?? '') && previous === head)) return 'routine';

  const { command, fromList } = queries.at(-1)!;
  if (fromList && /^(?:FROM|JOIN|,)$/.test(previous)) return 'object';
  if ((command === 'UPDATE' && previous === 'UPDATE') ||
      (command === 'DELETE' && previous === 'DELETE') ||
      (command === 'INSERT' && /^(?:INTO|INSERT)$/.test(previous)) ||
      (command === 'MERGE' && /^(?:INTO|USING)$/.test(previous))) return 'object';

  if (ddlTarget.test(previous) && /^(?:CREATE|ALTER|DROP|TRUNCATE|COMMENT|LOCK|ANALYZE|FLASHBACK)$/.test(head ?? '')) return 'object';
  if (previous === 'ON' && /^(?:GRANT|REVOKE)$/.test(head ?? '')) return 'object';
  if (header && offset === header[0].length - header[2].length) return 'object';

  if (plsql && (parts.length > 1 ? /^\s*%\s*(?:TYPE|ROWTYPE)\b/i : /^\s*%\s*ROWTYPE\b/i).test(suffix)) return 'object';
  if (parts.length > 1 && /^(?:NEXTVAL|CURRVAL)$/i.test(parts.at(-1)!) && (command || plsql)) return 'object';
  if (/^\s*\(/.test(suffix) && (plsql || queries.some(query => query.command)) && expressionStart.test(previous)) return 'routine';
  if (plsql && beginDepth > 0 && /^(?:BEGIN|THEN|ELSE|LOOP|;)$/i.test(previous) && /^\s*;/.test(suffix)) return 'routine';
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
    return { parts: names, text: sql.slice(start, end), ...(kind === 'routine' ? { routine: true, offset: start } : {}) };
  }
}

const declarationName = new RegExp(`^\\s+(${identifier}(?:\\s*\\.\\s*${identifier})?)`);

/** Find a routine declaration, preferring its implementation to a forward declaration. */
function findRoutineSource(code: string, matches: (names: string[], start: number) => boolean, allowDeclaration: boolean) {
  let declaration: number | undefined;
  for (const token of code.matchAll(contextToken)) {
    if (!/^(?:PROCEDURE|FUNCTION)$/i.test(token[0])) continue;
    const after = token.index + token[0].length;
    const match = declarationName.exec(code.slice(after));
    if (!match) continue;
    const offset = after + match[0].length - match[1].length;
    const names = Array.from(match[1].matchAll(identifiers), ([name]) => normalizeName(name));
    if (!matches(names, offset)) continue;
    declaration ??= offset;
    let depth = 0;
    for (const [next] of code.slice(after + match[0].length).matchAll(contextToken)) {
      if (next === '(') depth++;
      else if (next === ')') depth--;
      else if (!depth && /^(?:IS|AS)$/i.test(next)) return offset;
      else if (!depth && next === ';') break;
    }
  }
  return allowDeclaration ? declaration : undefined;
}

export function packageRoutineOffset(source: string, member: string) {
  return findRoutineSource(maskWorksheetSql(source, true, false, true), names => names.length === 1 && names[0] === member, true);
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
    const topRoutine = /^(?:PROCEDURE|FUNCTION)$/i.test(header?.[1] ?? '');
    const at = findRoutineSource(text, (names, offset) => {
      if (names.at(-1) !== member) return false;
      if (topRoutine && header && offset === header[0].length - header[2].length) {
        return !owner && (!qualifier || unit[0] === qualifier && unit.length === 2);
      }
      if (!qualifier) return range === call && names.length === 1;
      return packageUnit && qualifier === unit.at(-1) && (!owner || unit.length === 2 && owner === unit[0]);
    }, false);
    if (at !== undefined) return range.start + at;
  }
}
