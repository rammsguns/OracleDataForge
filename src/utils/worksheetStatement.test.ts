import assert from 'node:assert/strict';
import test from 'node:test';
import { localRoutineOffset, objectReferenceAt, packageRoutineOffset } from './objectReference';
import { isServerOutputOn, isWorksheetClientDirective, worksheetStatement, worksheetStatements, statementRanges } from './worksheetStatement';

test('object navigation recognizes Oracle identifiers and skips comments, literals, binds and database links', () => {
  const sql = `BEGIN
  "App.Owner"."Order""Pkg".submit_order(:order_id);
  INSERT INTO audit$log VALUES (nq'[Example "string" and '' text]');
  -- COMMENT_OBJECT
  COPY_FROM_REMOTE@REMOTE_DB;
END;`;
  const at = (text: string) => objectReferenceAt(sql, sql.indexOf(text) + 1, true)?.parts;
  assert.deepEqual(at('App.Owner'), ['App.Owner', 'Order"Pkg', 'SUBMIT_ORDER']);
  assert.deepEqual(at('submit_order'), ['App.Owner', 'Order"Pkg', 'SUBMIT_ORDER']);
  assert.deepEqual(at('audit$log'), ['AUDIT$LOG']);
  for (const text of ['order_id', 'string', 'COMMENT_OBJECT', 'COPY_FROM_REMOTE', 'REMOTE_DB']) {
    assert.equal(at(text), undefined, text);
  }
});

test('object navigation ignores unquoted reserved words in SQL and PL/SQL', () => {
  const sql = 'SeLeCt * FrOm hr."WHERE" WhErE id = 1;\nSELECT * FROM type;\nBEGIN\n  IF ready THEN run_job; END IF;\nEND;';
  const at = (text: string) => objectReferenceAt(sql, sql.indexOf(text) + 1, true)?.parts;
  for (const text of ['SeLeCt', 'FrOm', 'WhErE', 'BEGIN', 'IF', 'END']) assert.equal(at(text), undefined, text);
  assert.deepEqual(at('"WHERE"'), ['HR', 'WHERE']);
  assert.deepEqual(at('type'), ['TYPE']);
  assert.deepEqual(at('run_job'), ['RUN_JOB']);
  assert.equal(objectReferenceAt('IF ready THEN', 1, false), undefined);
  assert.equal(objectReferenceAt('schema.FROM', 2, true), undefined);
});

test('object navigation excludes syntax and unqualified built-in calls while retaining object identifiers', () => {
  const sql = `SELECT CaSe WHEN CoUnT /* comment */ (*) > 0 THEN NVL(1, 0) END,
    STDDEV(salary) OvEr (PARTITION BY dept_id), SYSTIMESTAMP, app.count(*), "COUNT"(1)
    FROM employees LEFT JoIn app.join USING (dept_id), "CASE" ORDER BY dept_id NULLS LAST`;
  for (const worksheet of [true, false]) {
    const at = (word: string) => objectReferenceAt(sql, sql.indexOf(word) + 1, worksheet)?.parts;
    for (const word of ['CaSe', 'CoUnT', 'NVL', 'STDDEV', 'OvEr', 'PARTITION', 'SYSTIMESTAMP', 'LEFT', 'JoIn', 'USING', 'NULLS', 'LAST']) {
      assert.equal(at(word), undefined, word);
    }
    assert.deepEqual(at('count(*)'), ['APP', 'COUNT']);
    assert.deepEqual(at('app.join'), ['APP', 'JOIN']);
    assert.deepEqual(at('"CASE"'), ['CASE']);
    assert.deepEqual(at('"COUNT"'), ['COUNT']);
    assert.deepEqual(at('employees'), ['EMPLOYEES']);
  }
  assert.deepEqual(objectReferenceAt('select * from count', 15, true)?.parts, ['COUNT']);
});

test('object navigation skips columns, aliases, filter values and prose while keeping SQL targets', () => {
  const sql = `SELECT proj.order_id AS order_label FROM shop.orders proj, shop.stores
    WHERE proj.status = pending_status AND proj."Region" = 'West'
      AND (shop.is_visible(proj.category) = 1 OR EXISTS (SELECT 1 FROM shop.permissions))
    ORDER BY sort_column;
    Some notes with shop.orders and other_text();`;
  const at = (token: string, start = 0) => objectReferenceAt(sql, sql.indexOf(token, start) + 1, true)?.parts;
  for (const token of ['order_id', 'order_label', 'status', 'pending_status', 'Region', 'West', 'category', 'sort_column', 'Some', 'other_text']) {
    assert.equal(at(token), undefined, token);
  }
  assert.equal(at('shop.orders', sql.indexOf('Some')), undefined);
  for (const [token, name] of [['shop.orders', 'ORDERS'], ['shop.stores', 'STORES'], ['shop.permissions', 'PERMISSIONS'], ['shop.is_visible', 'IS_VISIBLE']]) {
    assert.deepEqual(at(token), ['SHOP', name]);
  }
  assert.equal(objectReferenceAt('app.customer_pkg.refresh_data()', 6, false), undefined);
});

test('object navigation uses the PL/SQL body context and skips text after the source ends', () => {
  const source = `PACKAGE BODY customer_jobs AS
    PROCEDURE run IS
      v_name customers.name%TYPE;
    BEGIN
      UPDATE customers SET name = v_name WHERE id = target_id;
      app.refresh_cache;
    END run;
    PROCEDURE notify IS
    BEGIN
      app.send_notice();
    END notify;
  END customer_jobs;
  app.outside_body();`;
  const at = (token: string) => objectReferenceAt(source, source.indexOf(token) + 1, false)?.parts;
  assert.deepEqual(at('customers.name'), ['CUSTOMERS']);
  assert.deepEqual(at('customers SET'), ['CUSTOMERS']);
  assert.deepEqual(at('refresh_cache'), ['APP', 'REFRESH_CACHE']);
  assert.deepEqual(at('send_notice'), ['APP', 'SEND_NOTICE']);
  assert.equal(at('target_id'), undefined);
  assert.equal(at('outside_body'), undefined);
  const initialized = source.replace('END customer_jobs;', 'BEGIN app.initialize(); END;');
  assert.deepEqual(objectReferenceAt(initialized, initialized.indexOf('initialize') + 1, false)?.parts, ['APP', 'INITIALIZE']);
  assert.equal(objectReferenceAt(initialized, initialized.indexOf('outside_body') + 1, false), undefined);
});

test('routine references in worksheet scripts recognize qualified calls and local definitions', () => {
  const sql = `CREATE OR REPLACE PACKAGE BODY app.jobs AS
    PROCEDURE "Run-Job" IS BEGIN NULL; END;
  END jobs;
  /
  EXEC app.jobs."Run-Job";
  SELECT app.score_item(item_id) FROM items;`;
  const at = (name: string) => objectReferenceAt(sql, sql.lastIndexOf(name) + 1, true)!;
  const run = at('"Run-Job"');
  assert.equal(run.routine, true);
  assert.deepEqual(run.parts, ['APP', 'JOBS', 'Run-Job']);
  assert.equal(localRoutineOffset(sql, run, true), sql.indexOf('"Run-Job"'));
  const score = at('score_item');
  assert.equal(score.routine, true);
  assert.equal(localRoutineOffset(sql, score, true), undefined);
});

test('DDL targets preserve the Oracle object type for same-named objects', () => {
  for (const [sql, type] of [
    ['DROP INDEX app.order_log', 'INDEX'], ['ALTER TABLE app.order_log MOVE', 'TABLE'],
    ['COMMENT ON MATERIALIZED VIEW app.order_log IS NULL', 'MATERIALIZED VIEW'],
    ['ALTER PACKAGE app.order_log COMPILE BODY', 'PACKAGE'],
  ]) {
    const reference = objectReferenceAt(sql, sql.indexOf('order_log') + 1, true);
    assert.deepEqual(reference?.parts, ['APP', 'ORDER_LOG']);
    assert.equal(reference?.objectType, type);
  }
});

test('qualified routines are recognized inside PL/SQL control-flow conditions', () => {
  const sql = 'BEGIN IF app.is_ready(1) THEN NULL; ELSIF app.retry(1) THEN NULL; END IF; WHILE app.has_work(1) LOOP NULL; END LOOP; END;';
  for (const name of ['is_ready', 'retry', 'has_work']) {
    const reference = objectReferenceAt(sql, sql.indexOf(name) + 1, true);
    assert.equal(reference?.routine, true);
    assert.deepEqual(reference?.parts, ['APP', name.toUpperCase()]);
  }
});

test('routine navigation respects nested declarations and remains active in later package members', () => {
  const sql = [
    '-- package header', 'PACKAGE BODY jobs AS',
    'PROCEDURE wrapper IS',
    '  PROCEDURE run_job IS BEGIN NULL; END run_job;',
    '  PROCEDURE private_helper IS BEGIN NULL; END;',
    '  BEGIN CASE flag WHEN 1 THEN BEGIN run_job(); END; END CASE; END wrapper;',
    'PROCEDURE run_job IS BEGIN NULL; END;',
    'PROCEDURE notify IS BEGIN jobs.run_job(); private_helper(); app.send_notice(); END;',
    'END jobs;', 'app.outside_body();',
  ].join('\n');
  const at = (name: string) => objectReferenceAt(sql, sql.indexOf(name) + 1, false)!;
  const packageMember = sql.lastIndexOf('PROCEDURE run_job') + 'PROCEDURE '.length;
  assert.equal(packageRoutineOffset(sql, 'RUN_JOB'), packageMember);
  assert.equal(packageRoutineOffset(sql, 'PRIVATE_HELPER'), undefined);
  assert.equal(localRoutineOffset(sql, at('run_job()'), false), sql.indexOf('run_job IS'));
  assert.equal(localRoutineOffset(sql, at('jobs.run_job()'), false), packageMember);
  assert.equal(localRoutineOffset(sql, at('private_helper()'), false), undefined);
  assert.equal(at('send_notice').routine, true);
  assert.equal(at('outside_body'), undefined);
});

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
