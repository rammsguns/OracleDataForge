import assert from 'node:assert/strict';
import test from 'node:test';
import { isServerOutputOn, isWorksheetClientDirective, worksheetStatement, worksheetStatements, statementRanges } from './worksheetStatement';
test('SHOW USER is executed separately from grants with or without a semicolon', () => {
  for (const show of ['show user;', 'SHOW USER', 'show user -- current session']) {
    const grant = 'GRANT CREATE SESSION TO app;';
    const sql = `-- worksheet\n${show}\n${grant}\nREVOKE CREATE SESSION FROM app;`;
    assert.deepEqual(worksheetStatements(sql, 0, sql.length), [show, grant, 'REVOKE CREATE SESSION FROM app;']);
    assert.equal(worksheetStatement(sql, sql.indexOf('GRANT')), grant);
    assert.equal(isWorksheetClientDirective(show), false);
  }
});
test('runs either query from the reported worksheet', () => {
  const sql = '-- worksheet\n-- Ctrl+Enter\nSELECT * FROM categories;\nSELECT * FROM customers;';
  assert.equal(worksheetStatement(sql, sql.indexOf('categories')), 'SELECT * FROM categories;');
  assert.equal(worksheetStatement(sql, sql.length), 'SELECT * FROM customers;');
});
test('selection takes priority and multiple selected statements are rejected', () => {
  const sql = 'SELECT 1 FROM dual;\nSELECT 2 FROM dual;';
  assert.equal(worksheetStatement(sql, 19, sql.length), 'SELECT 2 FROM dual;');
  assert.throws(() => worksheetStatement(sql, 0, sql.length), /one statement/);
});
test('ignores delimiters in comments, identifiers and Oracle literals', () => {
  for (const literal of ["'a;b'", "'a'';b'", "q'[a';b]'", "q'!a';b!'", '"a;b"']) {
    const sql = `SELECT ${literal} FROM dual /* ; */; -- ;\nSELECT 2 FROM dual;`;
    assert.equal(statementRanges(sql).length, 2, literal);
    assert.equal(worksheetStatement(sql, sql.length), 'SELECT 2 FROM dual;');
  }
});
test('preserves PL/SQL internal semicolons and strips slash terminators', () => {
  const block = 'BEGIN\n  NULL;\n  BEGIN NULL; END;\nEND;';
  const sql = block + '\n/\nSELECT 1 FROM dual;';
  assert.equal(worksheetStatement(sql, 10), block);
  assert.equal(worksheetStatement(sql, sql.length), 'SELECT 1 FROM dual;');
  assert.equal(worksheetStatement('-- heading\n' + block, 0), block);
  assert.equal(worksheetStatement('CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;'), 'CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;');
});
test('empty or comment-only worksheets do not execute', () => {
  assert.equal(worksheetStatement('-- test\n/* comment */'), '');
  assert.equal(worksheetStatement(''), '');
});

test('selected scripts split SQL and standalone slashes without repeating statements', () => {
  const sql = "-- heading\nCREATE TABLE t (id NUMBER);\n/\nINSERT INTO t VALUES (1);\nCOMMIT;";
  assert.deepEqual(worksheetStatements(sql, 0, sql.length), [
    'CREATE TABLE t (id NUMBER);', 'INSERT INTO t VALUES (1);', 'COMMIT;',
  ]);
  assert.deepEqual(worksheetStatements(sql, sql.indexOf('INSERT')), ['INSERT INTO t VALUES (1);']);
});
test('selected scripts preserve PL/SQL blocks and literal delimiters', () => {
  const sql = "BEGIN NULL; END;\n/\nSELECT ';' FROM dual;";
  assert.deepEqual(worksheetStatements(sql, 0, sql.length), ['BEGIN NULL; END;', "SELECT ';' FROM dual;"]);
});

test('SERVEROUTPUT directives are separate from the following PL/SQL block', () => {
  const block = "BEGIN\n DBMS_OUTPUT.PUT_LINE('hello');\nEND;";
  const sql = `-- heading\nSET SERVEROUTPUT ON\n${block}\n/\nSELECT 1 FROM dual;`;
  const statements = worksheetStatements(sql, 0, sql.length);
  assert.deepEqual(statements, ['SET SERVEROUTPUT ON', block, 'SELECT 1 FROM dual;']);
  assert.deepEqual(statements.filter(statement => !isServerOutputOn(statement)), [block, 'SELECT 1 FROM dual;']);
  assert.equal(worksheetStatement(sql, sql.indexOf('PUT_LINE')), block);
});

test('SERVEROUTPUT supports SQL*Plus size and format options and CRLF', () => {
  for (const directive of ['set serveroutput on;', 'SET SERVEROUTPUT ON SIZE UNLIMITED', 'SET SERVEROUTPUT ON SIZE 100000 FORMAT WRAPPED', 'SET SERVEROUTPUT ON -- display output']) {
    const script = directive + '\r\nBEGIN NULL; END;\r\n/';
    const statements = worksheetStatements(script, 0, script.length);
    assert.equal(statements.length, 2);
    assert.equal(isServerOutputOn(statements[0]), true);
    assert.equal(statements[1], 'BEGIN NULL; END;');
  }
  assert.equal(isServerOutputOn('SET SERVEROUTPUT ON invalid'), false);
});

test('SERVEROUTPUT text in comments, literals and blocks stays untouched', () => {
  const block = "BEGIN\n DBMS_OUTPUT.PUT_LINE(q'[\nSET SERVEROUTPUT ON\n]');\nEND;";
  assert.deepEqual(worksheetStatements(block, 0, block.length), [block]);
  assert.equal(isServerOutputOn("SELECT 'SET SERVEROUTPUT ON' FROM dual;"), false);
  assert.equal(isServerOutputOn('-- SET SERVEROUTPUT ON'), false);
});

test('SQL Developer exports separate annotations and settings from inserts', () => {
  const insert = "Insert into MAT_EMAILS_GPID (EMAIL) values ('a&b@example.com');";
  const sql = `REM INSERTING into MAT_EMAILS_GPID\r\nSET DEFINE OFF;\r\n${insert}\r\nCOMMIT;`;
  const statements = worksheetStatements(sql, 0, sql.length);
  assert.equal(statements.length, 4);
  assert.deepEqual(statements.filter(item => !isWorksheetClientDirective(item)), [insert, 'COMMIT;']);
  assert.equal(worksheetStatement(sql, sql.indexOf('values')), insert);
});

test('client annotations tolerate quotes and semicolons and common display settings', () => {
  for (const directive of ["REM customer's export;", 'remark export', 'PROMPT Loading data;', 'set define off', 'SET FEEDBACK OFF;', 'SET PAGESIZE 0', 'SET VERIFY OFF -- export']) {
    const sql = `${directive}\nSELECT 1 FROM dual;`;
    const statements = worksheetStatements(sql, 0, sql.length);
    assert.equal(statements.length, 2, directive);
    assert.equal(isWorksheetClientDirective(statements[0]), true, directive);
    assert.equal(statements[1], 'SELECT 1 FROM dual;');
  }
});

test('client handling preserves SQL, PL/SQL and execution-affecting settings', () => {
  for (const sql of ['SET TRANSACTION READ ONLY;', 'SET ROLE ALL;', 'SET DEFINE ON;', 'SET AUTOCOMMIT ON;', "SELECT 'REM export' FROM dual;"]) {
    assert.equal(isWorksheetClientDirective(sql), false, sql);
  }
  const block = "BEGIN\n DBMS_OUTPUT.PUT_LINE(q'[\nREM export\nSET DEFINE OFF;\n]');\nEND;";
  assert.deepEqual(worksheetStatements(block, 0, block.length), [block]);
});
