import { isWorksheetPlsql, maskWorksheetSql } from './worksheetStatement';

/** Adapt SQL*Plus worksheet syntax to the single statement accepted by node-oracledb. */
export function prepareWorksheetSql(sql: string): string {
  const code = maskWorksheetSql(sql, false);
  if (/^\s*show\s+user\s*;?\s*$/i.test(code)) return 'SELECT USER AS "USER" FROM DUAL';

  // Inspect comments as whitespace, but preserve the original SQL and error offsets.
  if (isWorksheetPlsql(code)) {
    // The API's driver adapter detects PL/SQL after leading whitespace. Keep line
    // offsets while hiding leading comments so it retains the block's END;.
    const start = code.search(/\S/);
    return code.slice(0, start) + sql.slice(start);
  }
  const end = code.trimEnd().length;
  return code[end - 1] === ';' ? sql.slice(0, end - 1) + sql.slice(end) : sql;
}
