import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareWorksheetSql } from './worksheetSql.ts';

test('SHOW USER queries the current Oracle session', () => {
  for (const sql of ['show user;', 'SHOW USER', '-- current user\nshow /* session */ user; -- result']) {
    assert.equal(prepareWorksheetSql(sql), 'SELECT USER AS "USER" FROM DUAL');
  }
  assert.equal(prepareWorksheetSql('SHOW USER; GRANT CREATE SESSION TO app;'), 'SHOW USER; GRANT CREATE SESSION TO app');
});

test('GRANT and REVOKE lose only the client terminator, including before comments', () => {
  for (const sql of ['GRANT CREATE SESSION TO app', 'GRANT SELECT ON "My Table" TO "App"', 'REVOKE SELECT ON t FROM app']) {
    assert.equal(prepareWorksheetSql(sql + ';'), sql);
    assert.equal(prepareWorksheetSql(sql + '; -- done'), sql + ' -- done');
    assert.equal(prepareWorksheetSql(sql + '; /* done */'), sql + ' /* done */');
  }
});

test('preparation preserves literals and commented PL/SQL block terminators', () => {
  for (const sql of ["SELECT ';--' FROM dual", "SELECT q'[/*;*/]' FROM dual"]) {
    assert.equal(prepareWorksheetSql(sql + '; -- done'), sql + ' -- done');
  }
  for (const sql of ['-- header\nBEGIN NULL; END;', '/* header */ CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;']) {
    const prepared = prepareWorksheetSql(sql);
    assert.match(prepared, /^\s*(BEGIN|CREATE)/);
    assert.ok(prepared.endsWith('END;'));
    assert.equal(prepared.split('\n').length, sql.split('\n').length);
  }
});

test('query client adapts worksheet commands and preserves connection and transaction guards', async () => {
  const { api } = await import('./api');
  const originalFetch = globalThis.fetch;
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ columns: [], rows: [], rowsReturned: 0 }), { status: 200 });
  };
  try {
    await api.query('worksheet-connection', 'SHOW USER;', false, 'private-session');
    await api.query('worksheet-connection', 'GRANT CREATE SESSION TO app; -- grant', true, 'private-session');
    assert.deepEqual(calls, [
      { url: '/api/connections/worksheet-connection/query', body: { sql: 'SELECT USER AS "USER" FROM DUAL', confirm: false, transactionId: 'private-session', closeTransaction: false } },
      { url: '/api/connections/worksheet-connection/query', body: { sql: 'GRANT CREATE SESSION TO app -- grant', confirm: true, transactionId: 'private-session', closeTransaction: false } },
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
