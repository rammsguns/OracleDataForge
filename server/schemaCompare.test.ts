import test from "node:test";
import assert from "node:assert/strict";
import type oracledb from "oracledb";
import { compareCatalog, compareCatalogTypes, readCatalogTypes, compareDataLiteral, compareSchema, compareSchemaObjects, compareTableData, diffCompareData, remapSxml } from "./schemaCompare.ts";
import { targetNamespaceCollision, compareObjectKey, deploymentScript, type CompareCatalog, type SchemaCompareRequest, type SchemaCompareResult } from "../src/utils/schemaCompare.ts";

test("schema names preserve quoted case and reject SQL fragments", () => {
  assert.equal(compareSchema("dev", "OTHER"), "DEV");
  assert.equal(compareSchema('"Mixed Case"', "OTHER"), "Mixed Case");
  assert.equal(compareSchema("", "APP"), "APP");
  assert.throws(() => compareSchema("DEV; DROP USER PROD", "APP"));
});
test("SXML remapping only rewrites schema elements, escaping XML characters", () => {
  assert.equal(remapSxml("<SCHEMA>DEV</SCHEMA><NAME>DEV</NAME><SCHEMA>OTHER</SCHEMA>", "DEV", "A&B"),
    "<SCHEMA>A&amp;B</SCHEMA><NAME>DEV</NAME><SCHEMA>OTHER</SCHEMA>");
});
test("data diff matches composite keys, handles precision, nulls and escaped literals", () => {
  const cols = [{ name: "ID", type: "NUMBER" }, { name: "CODE", type: "VARCHAR2" }, { name: "VALUE", type: "VARCHAR2" }];
  const result = diffCompareData([
    { ID: "9007199254740993", CODE: "A", VALUE: "O'Brien" },
    { ID: "2", CODE: "A", VALUE: null },
  ], [
    { ID: "3", CODE: "A", VALUE: "deleted" },
    { ID: "9007199254740993", CODE: "A", VALUE: "old" },
  ], cols, ["ID", "CODE"], '"PROD"."ITEMS"');
  assert.equal(result.status, "different");
  assert.deepEqual([result.inserted, result.updated, result.deleted], [1, 1, 1]);
  assert.match(result.script, /O''Brien/);
  assert.match(result.script, /9007199254740993/);
  assert.match(result.script, /VALUES \(2, 'A', NULL\)/);
  assert.ok(result.script.startsWith("DELETE"));
});
test("data equality is independent of fetch order and duplicate keys block scripts", () => {
  const cols = [{ name: "ID", type: "NUMBER" }];
  assert.equal(diffCompareData([{ ID: "1" }, { ID: "2" }], [{ ID: "2" }, { ID: "1" }], cols, ["ID"], "T").status, "same");
  const duplicate = diffCompareData([{ ID: "1" }, { ID: "1" }], [], cols, ["ID"], "T");
  assert.equal(duplicate.status, "skipped"); assert.equal(duplicate.script, "");
  assert.throws(() => compareDataLiteral("0); DELETE FROM T;--", "NUMBER"));
  assert.equal(compareDataLiteral("12.34E+10", "NUMBER"), "12.34E+10");
  assert.match(compareDataLiteral("2030-01-01 12:00:00", "DATE"), /^TO_DATE\(/);
  assert.equal(compareDataLiteral("你好", "NVARCHAR2"), "N'你好'");
  assert.equal(compareDataLiteral("a\n/\nb", "VARCHAR2"), "'a' || CHR(10) || '/' || CHR(10) || 'b'");
  assert.ok(compareDataLiteral("x".repeat(4000), "VARCHAR2").includes(" || "));
});
const object = { name: "P", type: "PROCEDURE" };
const catalog: CompareCatalog = { schema: "DEV", objects: [object], types: ["PROCEDURE"] };
const input: SchemaCompareRequest = { sourceId: "dev", sourceSchema: "DEV", targetSchema: "PROD", objects: [object], compareData: false, rowLimit: 1000, includeStorage: false };
function fakeConnection(execute: (sql: string, binds: Record<string, unknown>) => unknown) {
  return { execute: async (sql: string, binds: Record<string, unknown>) => execute(sql, binds) } as unknown as oracledb.Connection;
}
test('type discovery projects only type names and keeps the same catalog visibility rules', async () => {
  const queries: string[] = [];
  const conn = fakeConnection((sql, binds) => {
    queries.push(sql);
    assert.equal(binds.owner, 'DEV');
    if (sql.includes('all_users')) return {rows: [{USERNAME: 'DEV'}]};
    assert.match(sql, /^SELECT DISTINCT object_type FROM all_objects/);
    assert.match(sql, /generated = 'N'/);
    assert.match(sql, /SELECT mview_name FROM all_mviews/);
    return {rows: [{OBJECT_TYPE: 'PACKAGE'}, {OBJECT_TYPE: 'TABLE'}]};
  });
  assert.deepEqual(await compareCatalogTypes(conn, 'DEV'), {schema: 'DEV', types: ['PACKAGE', 'TABLE']});
  assert.equal(queries.length, 2);
  await assert.rejects(() => compareCatalogTypes(fakeConnection(() => ({rows: []})), 'MISSING'), /does not exist/);
  await assert.rejects(() => compareCatalogTypes(fakeConnection(() => {throw new Error('ORA-01031');}), 'DEV'), /ORA-01031/);
});

test('catalog loading binds only explicitly selected types and rejects invalid or empty selections before querying', async () => {
  const conn = fakeConnection((sql, binds) => {
    if (sql.includes('all_users')) return {rows: [{USERNAME: 'DEV'}]};
    assert.match(sql, /object_type IN \(:type0, :type1\)/);
    assert.deepEqual(binds, {owner: 'DEV', type0: 'TABLE', type1: 'MATERIALIZED VIEW'});
    return {rows: [{OBJECT_NAME: 'T', OBJECT_TYPE: 'TABLE'}]};
  });
  assert.deepEqual((await compareCatalog(conn, 'DEV', ['TABLE', 'MATERIALIZED VIEW', 'TABLE'])).objects, [{name: 'T', type: 'TABLE'}]);
  assert.deepEqual(readCatalogTypes('PACKAGE'), ['PACKAGE']);
  for (const value of [undefined, null, [], {}, [''], [1], [['TABLE']], ["TABLE') OR 1=1--"], Array(101).fill('TABLE')]) {
    assert.throws(() => readCatalogTypes(value), /Select between/);
  }
  let calls = 0;
  await assert.rejects(() => compareCatalog(fakeConnection(() => {calls++; return {rows: []};}), 'DEV', []), /Select between/);
  assert.equal(calls, 0);
});

test("metadata errors propagate, never become an empty equal catalog", async () => {
  const conn = fakeConnection(() => { throw new Error("ORA-01031"); });
  await assert.rejects(() => compareCatalog(conn, "DEV"), /ORA-01031/);
  const [r] = await compareSchemaObjects(conn, conn, input, catalog, { ...catalog, schema: "PROD" });
  assert.equal(r.status, "error"); assert.match(r.warning!, /ORA-01031/);
});
test("source DDL is mapped to target while literals retain their meaning", async () => {
  const src = fakeConnection(() => ({ outBinds: { output: `CREATE OR REPLACE PROCEDURE "DEV"."P" AS BEGIN DEV.RUN; dbms_output.put_line('DEV.RUN'); END;\n/` } }));
  const dst = fakeConnection(() => ({ outBinds: { output: "CREATE OR REPLACE PROCEDURE P AS BEGIN NULL; END;\n/" } }));
  const [r] = await compareSchemaObjects(src, dst, input, catalog, { ...catalog, schema: "PROD" });
  assert.equal(r.status, "changed"); assert.match(r.script, /"PROD"\."P"/);
  assert.match(r.script, /"PROD"\.RUN/); assert.match(r.script, /'DEV.RUN'/);
});
test("cross-database ALTER generation submits target first and desired source second", async () => {
  let documents: Record<string, unknown> = {};
  const src = fakeConnection(sql => {
    if (sql.includes("'SXML'")) {
      assert.match(sql, /'PHYSICAL_PROPERTIES', FALSE/);
      return { outBinds: { output: "<TABLE><SCHEMA>DEV</SCHEMA><NAME>T</NAME></TABLE>" } };
    }
    return { outBinds: { output: "CREATE TABLE DEV.T (ID NUMBER, X NUMBER);" } };
  });
  const dst = fakeConnection((sql, binds) => {
    if (sql.includes("'SXML'")) return { outBinds: { output: "<TABLE><SCHEMA>PROD</SCHEMA><NAME>T</NAME><OLD/></TABLE>" } };
    if (sql.includes("OPENC")) { documents = binds; return { outBinds: { output: 'ALTER TABLE "PROD"."T" ADD X NUMBER; ' } }; }
    return { outBinds: { output: "CREATE TABLE PROD.T (ID NUMBER);" } };
  });
  const tables = { schema: "DEV", objects: [{ name: "T", type: "TABLE" }], types: ["TABLE"] };
  const [r] = await compareSchemaObjects(src, dst, { ...input, objects: tables.objects }, tables, { ...tables, schema: "PROD" });
  assert.equal(r.status, "changed"); assert.match(r.script, /ALTER TABLE "PROD"/);
  assert.match((documents.targetDoc as { val: string }).val, /<OLD\/>/);
  assert.equal((documents.sourceDoc as { val: string }).val, "<TABLE><SCHEMA>PROD</SCHEMA><NAME>T</NAME></TABLE>");
});
test("unsupported types and failed ALTER generation require manual review", async () => {
  const conn = fakeConnection(sql => {
    if (sql.includes("'SXML'")) throw new Error("SXML unavailable");
    return { outBinds: { output: "source" } };
  });
  const dst = fakeConnection(() => ({ outBinds: { output: "target" } }));
  const objects = [{ name: "T", type: "TABLE" }, { name: "J", type: "JOB" }];
  const cat = { schema: "DEV", objects, types: ["TABLE", "JOB"] };
  const results = await compareSchemaObjects(conn, dst, { ...input, objects }, cat, cat);
  const t = results.find(o => o.name === "T")!;
  assert.equal(t.status, "changed"); assert.equal(t.script, ""); assert.match(t.warning!, /Manual migration required/);
  assert.equal(results.find(o => o.name === "J")!.status, "error");
});
test("data row caps never report equality or generate partial synchronization", async () => {
  const conn = fakeConnection(sql => {
    if (sql.includes("all_tab_cols")) return { rows: [{ COLUMN_NAME: "ID", DATA_TYPE: "NUMBER", VIRTUAL_COLUMN: "NO", IDENTITY_COLUMN: "NO" }] };
    if (sql.includes("all_constraints")) return { rows: [{ COLUMN_NAME: "ID" }] };
    assert.match(sql, /FETCH FIRST 3 ROWS ONLY/);
    return { rows: [{ ID: "1" }, { ID: "2" }, { ID: "3" }] };
  });
  const result = await compareTableData(conn, conn, "DEV", "PROD", "T", 2);
  assert.equal(result.status, "limited"); assert.equal(result.script, "");
});
test("tables without primary keys and tables with LOBs are explicitly skipped", async () => {
  for (const type of ["NUMBER", "CLOB"]) {
    const conn = fakeConnection(sql => sql.includes("all_tab_cols") ? { rows: [{ COLUMN_NAME: "X", DATA_TYPE: type }] } : { rows: [] });
    const result = await compareTableData(conn, conn, "DEV", "PROD", "T", 2);
    assert.equal(result.status, "skipped"); assert.equal(result.script, "");
  }
});
test("database links never reach the metadata exporter or exported definitions", async () => {
  let calls = 0;
  const conn = fakeConnection(() => { calls++; throw new Error("Database-link metadata must not be read"); });
  const objects = [{ name: "REMOTE_DB", type: "DATABASE LINK" }];
  const cat = { schema: "DEV", objects, types: ["DATABASE LINK"] };
  const [result] = await compareSchemaObjects(conn, conn, { ...input, objects }, cat, cat);
  assert.equal(calls, 0);
  assert.equal(result.status, "error");
  assert.match(result.warning!, /not supported/);
  assert.equal(result.sourceDdl, ""); assert.equal(result.targetDdl, ""); assert.equal(result.script, "");
});
test("data comparison rejects different lengths, precision, scale, semantics and nullability before reading rows", async () => {
  for (const field of ["DATA_LENGTH", "CHAR_LENGTH", "CHAR_USED", "DATA_PRECISION", "DATA_SCALE", "NULLABLE"]) {
    const source = fakeConnection(sql => {
      assert.ok(sql.includes("all_tab_cols"));
      assert.match(sql, new RegExp("\\b" + field + "\\b", "i"));
      return { rows: [{ COLUMN_NAME: "X", DATA_TYPE: "NUMBER", [field]: "source" }] };
    });
    const target = fakeConnection(sql => {
      assert.ok(sql.includes("all_tab_cols"));
      return { rows: [{ COLUMN_NAME: "X", DATA_TYPE: "NUMBER", [field]: "target" }] };
    });
    const result = await compareTableData(source, target, "DEV", "PROD", "T", 2);
    assert.equal(result.status, "skipped"); assert.match(result.message, /Column layouts differ/);
    assert.equal(result.script, "");
  }
});
test("mixed-case schema qualifiers are remapped without changing literal contents", async () => {
  const src = fakeConnection(() => ({ outBinds: { output: `CREATE PROCEDURE "Dev App"."P" AS BEGIN "Dev App".RUN; dbms_output.put_line('Dev App'); END;` } }));
  const dst = fakeConnection(() => ({ outBinds: { output: "other definition" } }));
  const [r] = await compareSchemaObjects(src, dst, { ...input, sourceSchema: "Dev App", targetSchema: 'Prod"App' }, catalog, catalog);
  assert.match(r.script, /"Prod""App"\."P"/);
  assert.match(r.script, /'Dev App'/);
});
test("script exports only selected objects, gates drops and data, and keeps DDL before DML", () => {
  const key = compareObjectKey(object);
  const removed = { name: "OLD", type: "TABLE" };
  const dropKey = compareObjectKey(removed);
  const result: SchemaCompareResult = { sourceSchema: "DEV", targetSchema: "PROD", sourceName: "Dev", targetName: "Prod", comparedAt: "2026-11-24", objects: [
    { ...object, key, status: "changed", sourceDdl: "", targetDdl: "", script: "CREATE OR REPLACE PROCEDURE P AS BEGIN NULL; END;\n/", data: { status: "different", inserted: 0, updated: 1, deleted: 0, message: "Changed", samples: [], script: "UPDATE T SET X = 1;" } },
    { ...removed, key: dropKey, status: "targetOnly", sourceDdl: "", targetDdl: "", script: "DROP TABLE OLD;" },
  ] };
  const normal = deploymentScript(result, new Set([key, dropKey]), false, false);
  assert.ok(!normal.includes("DROP TABLE OLD;")); assert.ok(!normal.includes("UPDATE T SET"));
  const full = deploymentScript(result, new Set([key, dropKey]), true, true);
  assert.ok(full.indexOf("DROP TABLE OLD;") < full.indexOf("UPDATE T SET"));
  assert.match(full, /CURRENT_SCHEMA = "PROD"/);
  assert.ok(!deploymentScript(result, new Set(), true, true).includes("CREATE OR REPLACE PROCEDURE"));
});


test('comparison blocks shared-namespace collisions without reading or exposing DDL', async () => {
  const view = {name: 'V', type: 'VIEW'};
  const sourceCatalog = {schema: 'DEV', objects: [view], types: ['VIEW']};
  const targetCatalog = {schema: 'PROD', objects: [{name: 'V', type: 'TABLE'}], types: ['TABLE']};
  const conn = fakeConnection(() => {throw new Error('Metadata must not be read for a collision');});
  const [result] = await compareSchemaObjects(conn, conn, {...input, objects: [view]}, sourceCatalog, targetCatalog);
  assert.equal(result.status, 'error'); assert.equal(result.script, '');
  assert.match(result.warning!, /VIEW V conflicts with existing TABLE V/);
});

test('Oracle namespace collision checks allow package bodies and separate index/trigger namespaces', () => {
  const target = {schema: 'PROD', objects: [{name: 'P', type: 'PACKAGE'}, {name: 'T', type: 'INDEX'}, {name: 'X', type: 'TRIGGER'}], types: []};
  assert.equal(targetNamespaceCollision({name: 'P', type: 'PACKAGE BODY'}, target), undefined);
  assert.equal(targetNamespaceCollision({name: 'T', type: 'TABLE'}, target), undefined);
  assert.equal(targetNamespaceCollision({name: 'X', type: 'TABLE'}, target), undefined);
  assert.equal(targetNamespaceCollision({name: 'P', type: 'TABLE'}, target)?.type, 'PACKAGE');
});


test('creation tablespaces affect deployment DDL while source definitions and existing target objects stay unchanged', async () => {
  const table = {name: 'T', type: 'TABLE'};
  const ddl = 'CREATE TABLE "DEV"."T" (ID NUMBER PRIMARY KEY);';
  const src = fakeConnection(() => ({outBinds: {output: ddl}}));
  const dst = fakeConnection(() => ({outBinds: {output: ddl.replace('DEV', 'PROD')}}));
  const catalog = {schema: 'DEV', objects: [table], types: ['TABLE']};
  const req = {...input, objects: [table], tableTablespace: 'DATA_T', indexTablespace: 'INDEX_T'};
  const [missing] = await compareSchemaObjects(src, dst, req, catalog, {...catalog, schema: 'PROD', objects: []});
  assert.equal(missing.sourceDdl, ddl);
  assert.match(missing.script, /USING INDEX TABLESPACE "INDEX_T"\) TABLESPACE "DATA_T"/);
  const [existing] = await compareSchemaObjects(src, dst, req, catalog, {...catalog, schema: 'PROD'});
  assert.equal(existing.status, 'same'); assert.equal(existing.script, '');
});

test("owned object source binds exact owner and name for specification, body and properties", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  const calls: { sql: string; binds: Record<string, string> }[] = [];
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    calls.push({ sql, binds });
    if (sql.includes("FROM all_objects")) return { rows: [{ OWNER: 'Other.Owner', OBJECT_TYPE: 'PACKAGE', STATUS: 'VALID', OBJECT_ID: 7 }, { OWNER: 'Other.Owner', OBJECT_TYPE: 'PACKAGE BODY', STATUS: 'VALID', OBJECT_ID: 8 }] };
    if (sql.includes("FROM all_source")) return { rows: [{ TEXT: binds.kind === 'PACKAGE' ? 'PACKAGE "Mixed" AS END;\n' : 'PACKAGE BODY "Mixed" AS END;\n' }] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  const result = await ownedObjectSource(conn, 'Other.Owner', 'Mixed', 'PACKAGE');
  assert.match(result.source!, /CREATE OR REPLACE PACKAGE "Mixed"/);
  assert.match(result.bodySource!, /CREATE OR REPLACE PACKAGE BODY "Mixed"/);
  assert.equal(result.properties?.[0].owner, 'Other.Owner');
  assert.ok(calls.every(call => call.binds.owner === 'Other.Owner' && call.binds.name === 'Mixed'));
});

test("owned DDL binds schema explicitly and reports metadata privilege failures", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  let fail = false;
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    assert.equal(binds.owner, "OTHER");
    assert.equal(binds.name, "T");
    if (sql.includes("FROM all_objects")) return { rows: [{ OWNER: 'OTHER', OBJECT_TYPE: 'TABLE', STATUS: 'VALID', OBJECT_ID: 10 }] };
    if (sql.includes("FROM all_tab_cols")) return { rows: [] };
    assert.match(sql, /GET_DDL\(:kind, :name, :owner\)/);
    assert.equal(binds.kind, "TABLE");
    if (fail) throw new Error("ORA-31603: insufficient privileges");
    return { rows: [{ DDL: 'CREATE TABLE "OTHER"."T" (ID NUMBER);' }] };
  } } as unknown as oracledb.Connection;
  assert.match((await ownedObjectSource(conn, 'OTHER', 'T', 'TABLE')).source!, /"OTHER"\."T"/);
  fail = true;
  const result = await ownedObjectSource(conn, 'OTHER', 'T', 'TABLE');
  assert.match(result.source!, /^-- TABLE/);
  assert.equal(result.error, undefined);
  assert.match(result.sourceNote!, /properties only/);
  assert.equal(result.properties?.[0].owner, "OTHER");
});

test("legacy object tabs resolve CAPP package source through CAPP_READ_ONLY without rejecting ownership", async () => {
  const { visibleOwnedObjectSource } = await import("./ownedObjectSource.ts");
  const calls: { sql: string; binds: Record<string, string> }[] = [];
  const name = "ADT_PKB_ACTIVO_FIJO";
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    calls.push({ sql, binds });
    if (sql.includes("SELECT DISTINCT owner")) return { rows: [{ OWNER: "CAPP", OBJECT_NAME: name, OBJECT_TYPE: "PACKAGE" }] };
    assert.equal(binds.owner, "CAPP");
    assert.equal(binds.name, name);
    if (sql.includes("FROM all_objects")) return { rows: [{ OWNER: "CAPP", OBJECT_TYPE: "PACKAGE", STATUS: "VALID", OBJECT_ID: 10 }] };
    if (sql.includes("FROM all_source")) return { rows: binds.kind === "PACKAGE" ? [{ TEXT: `PACKAGE ${name} AS END;` }] : [] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  const result = await visibleOwnedObjectSource(conn, name);
  assert.equal(result?.owner, "CAPP");
  assert.equal(result?.error, undefined);
  assert.match(result!.source!, /PACKAGE ADT_PKB_ACTIVO_FIJO/);
  assert.equal(calls[0].binds.exactname, name);
});

test("unqualified foreign object lookup refuses ambiguous owners instead of showing the wrong schema", async () => {
  const { visibleOwnedObjectSource } = await import("./ownedObjectSource.ts");
  let calls = 0;
  const conn = { execute: async () => {
    calls++;
    return { rows: ["CAPP", "OTHER"].map(owner => ({ OWNER: owner, OBJECT_NAME: "PKG", OBJECT_TYPE: "PACKAGE" })) };
  } } as unknown as oracledb.Connection;
  const result = await visibleOwnedObjectSource(conn, "PKG");
  assert.match(result!.error!, /Multiple visible objects/);
  assert.equal(calls, 1);
});

test("ORA-31603 reconstructs a qualified table definition with columns, defaults and constraints", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    assert.equal(binds.owner, "CAPP"); assert.equal(binds.name, "ADT_ACTIVO_FIJO_ORDEN_COMPRA");
    if (sql.includes("FROM all_objects")) return { rows: [{ OWNER: "CAPP", OBJECT_TYPE: "TABLE", STATUS: "VALID", OBJECT_ID: 1 }] };
    if (sql.includes("GET_DDL")) throw new Error('ORA-31603: object not found');
    if (sql.includes("FROM all_tab_cols")) return { rows: [
      { COLUMN_NAME: "ID", DATA_TYPE: "NUMBER", DATA_PRECISION: 12, DATA_SCALE: 0, NULLABLE: "N", DATA_DEFAULT: "42" },
      { COLUMN_NAME: "Mixed\"Name", DATA_TYPE: "VARCHAR2", CHAR_USED: "C", CHAR_LENGTH: 50, DATA_LENGTH: 200, NULLABLE: "Y", DATA_DEFAULT: "'O''Brien'" },
      { COLUMN_NAME: "PARENT_ID", DATA_TYPE: "NUMBER", NULLABLE: "Y" },
    ] };
    if (sql.includes("JOIN all_constraints")) return { rows: [{ CONSTRAINT_NAME: "FK_PARENT", REF_OWNER: "OTHER", REF_TABLE: "PARENT", REF_COLUMN: "ID", POSITION: 1 }] };
    if (sql.includes("FROM all_constraints")) return { rows: [
      { CONSTRAINT_NAME: "PK_ID", CONSTRAINT_TYPE: "P", STATUS: "ENABLED", VALIDATED: "VALIDATED" },
      { CONSTRAINT_NAME: "FK_PARENT", CONSTRAINT_TYPE: "R", DELETE_RULE: "SET NULL", STATUS: "DISABLED", VALIDATED: "NOT VALIDATED", DEFERRABLE: "DEFERRABLE", DEFERRED: "DEFERRED" },
      { CONSTRAINT_NAME: "CK_ID", CONSTRAINT_TYPE: "C", SEARCH_CONDITION: '"ID" > 0', STATUS: "ENABLED", VALIDATED: "VALIDATED" },
    ] };
    if (sql.includes("FROM all_cons_columns")) return { rows: [{ CONSTRAINT_NAME: "PK_ID", COLUMN_NAME: "ID" }, { CONSTRAINT_NAME: "FK_PARENT", COLUMN_NAME: "PARENT_ID" }] };
    throw new Error(`Unexpected query: ${sql}`);
  } } as unknown as oracledb.Connection;
  const result = await ownedObjectSource(conn, "CAPP", "ADT_ACTIVO_FIJO_ORDEN_COMPRA", "TABLE");
  assert.equal(result.error, undefined);
  assert.match(result.sourceNote!, /Reconstructed/);
  assert.match(result.source!, /CREATE TABLE "CAPP"\."ADT_ACTIVO_FIJO_ORDEN_COMPRA"/);
  assert.match(result.source!, /"ID" NUMBER\(12,0\) DEFAULT 42 NOT NULL/);
  assert.match(result.source!, /"Mixed""Name" VARCHAR2\(50 CHAR\) DEFAULT 'O''Brien'/);
  assert.match(result.source!, /PRIMARY KEY \("ID"\)/);
  assert.match(result.source!, /REFERENCES "OTHER"\."PARENT" \("ID"\) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED DISABLE NOVALIDATE/);
  assert.match(result.source!, /CHECK \("ID" > 0\)/);
  assert.match(result.source!, /not a complete recreation script/);
});

test("table reconstruction preserves virtual and identity columns and records invisible foreign keys", async () => {
  const { visibleTableDefinition } = await import("./tableDefinition.ts");
  const conn = { execute: async (sql: string) => {
    if (sql.includes("FROM all_tab_cols")) return { rows: [
      { COLUMN_NAME: "ID", DATA_TYPE: "NUMBER", IDENTITY_COLUMN: "YES", DATA_DEFAULT: '"CAPP"."ISEQ$$_1".nextval', NULLABLE: "N" },
      { COLUMN_NAME: "TOTAL", DATA_TYPE: "NUMBER", VIRTUAL_COLUMN: "YES", DATA_DEFAULT: '"PRICE"*"QTY"' },
    ] };
    if (sql.includes("FROM all_tab_identity_cols")) return { rows: [{ COLUMN_NAME: "ID", GENERATION_TYPE: "ALWAYS" }] };
    if (sql.includes("JOIN all_constraints")) return { rows: [] };
    if (sql.includes("FROM all_constraints")) return { rows: [{ CONSTRAINT_NAME: "FK_HIDDEN", CONSTRAINT_TYPE: "R" }] };
    if (sql.includes("FROM all_cons_columns")) return { rows: [{ CONSTRAINT_NAME: "FK_HIDDEN", COLUMN_NAME: "ID" }] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  const ddl = await visibleTableDefinition(conn, "CAPP", "T");
  assert.match(ddl!, /"ID" NUMBER GENERATED ALWAYS AS IDENTITY NOT NULL/);
  assert.doesNotMatch(ddl!, /ISEQ/);
  assert.match(ddl!, /"TOTAL" GENERATED ALWAYS AS \("PRICE"\*"QTY"\) VIRTUAL/);
  assert.match(ddl!, /Omitted: Foreign key "FK_HIDDEN"/);
});

test("restricted view DDL uses full LONG view text and preserves column aliases and bequeath", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  const query = "SELECT " + "/* full view text */".repeat(300) + " 1 FROM dual";
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    assert.equal(binds.owner, "CAPP"); assert.equal(binds.name, "ADT_VW_BITACORA_SISTEMA");
    if (sql.includes("FROM all_objects")) return { rows: [{ OBJECT_TYPE: "VIEW", OWNER: "CAPP", STATUS: "VALID", OBJECT_ID: 9 }] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    if (sql.includes("FROM all_views")) { assert.doesNotMatch(sql, /text_vc/i); return { rows: [{ TEXT: query, BEQUEATH: "CURRENT_USER" }] }; }
    if (sql.includes("FROM all_tab_columns")) return { rows: [{ COLUMN_NAME: 'Alias"Name' }] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  const result = await ownedObjectSource(conn, "CAPP", "ADT_VW_BITACORA_SISTEMA", "VIEW");
  assert.equal(result.error, undefined);
  assert.match(result.source!, /CREATE OR REPLACE VIEW "CAPP"\."ADT_VW_BITACORA_SISTEMA" \("Alias""Name"\) BEQUEATH CURRENT_USER/);
  assert.ok(result.source!.includes(query));
  assert.match(result.sourceNote!, /Reconstructed/);
});

test("package body remains viewable when specification source is restricted", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  const conn = { execute: async (sql: string, binds: Record<string, string>) => {
    if (sql.includes("FROM all_objects")) return { rows: [{ OBJECT_TYPE: "PACKAGE", OWNER: "CAPP" }, { OBJECT_TYPE: "PACKAGE BODY", OWNER: "CAPP" }] };
    if (sql.includes("FROM all_source")) return { rows: binds.kind === "PACKAGE BODY" ? [{ TEXT: "PACKAGE BODY PKG AS END;" }] : [] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  const result = await ownedObjectSource(conn, "CAPP", "PKG", "PACKAGE");
  assert.equal(result.error, undefined);
  assert.match(result.bodySource!, /CREATE OR REPLACE PACKAGE BODY/);
  assert.match(result.sourceNote!, /not visible/);
});

test("restricted object types retain properties without fabricated definitions", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  for (const type of ["PACKAGE", "PACKAGE BODY", "PROCEDURE", "FUNCTION", "TYPE", "TYPE BODY", "TRIGGER", "QUEUE", "JOB", "JAVA CLASS", "DATABASE LINK"]) {
    const conn = { execute: async (sql: string) => {
      if (sql.includes("FROM all_objects")) return { rows: [{ OBJECT_TYPE: type, OWNER: "CAPP", STATUS: "VALID", OBJECT_ID: 12 }] };
      if (sql.includes("FROM all_source")) return { rows: [] };
      if (sql.includes("GET_DDL")) throw new Error("ORA-31603: restricted");
      if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
    } } as unknown as oracledb.Connection;
    const result = await ownedObjectSource(conn, "CAPP", "OBJ", type);
    assert.equal(result.error, undefined, type);
    assert.match(result.sourceNote!, /properties only/);
    assert.ok(result.source!.split("\n").every(line => line.startsWith("--")));
    assert.equal(result.properties?.[0].objectId, 12);
  }
});

test("owned materialized view properties use the exact owner and preserve refresh availability", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  let lastRefreshDate: string | null | undefined = "2026-12-01 03:04:05";
  const conn = { execute: async (sql: string, binds: Record<string, unknown>) => {
    if (sql.includes("FROM all_objects")) {
      return { rows: [{ OBJECT_TYPE: "MATERIALIZED VIEW", OWNER: "Mixed.Owner", STATUS: "VALID", OBJECT_ID: 42 }] };
    }
    if (sql.includes("FROM all_mviews")) {
      assert.deepEqual(binds, { owner: "Mixed.Owner", name: "Mixed.View" });
      assert.match(sql, /TO_CHAR\(last_refresh_date,/);
      if (lastRefreshDate === undefined) return { rows: [] };
      return { rows: [{ LAST_REFRESH_DATE: lastRefreshDate }] };
    }
    if (sql.includes("GET_DDL")) return { rows: [{ DDL: "CREATE MATERIALIZED VIEW ..." }] };
    throw new Error(`Unexpected query: ${sql}`);
  } } as unknown as oracledb.Connection;

  const readView = () => ownedObjectSource(conn, "Mixed.Owner", "Mixed.View", "MATERIALIZED VIEW");
  assert.equal((await readView()).properties?.[0].lastRefreshDate, lastRefreshDate);
  lastRefreshDate = null;
  assert.equal((await readView()).properties?.[0].lastRefreshDate, null);
  lastRefreshDate = undefined;
  assert.equal((await readView()).properties?.[0].lastRefreshDate, undefined);
});

test("logical sequence fallback preserves precision and identifies cache boundary semantics", async () => {
  const { visibleObjectDefinition } = await import("./objectDefinition.ts");
  const conn = { execute: async () => ({ rows: [{ MIN_VALUE: "1", MAX_VALUE: "9999999999999999999999999999", INCREMENT_BY: "1", CACHE_SIZE: "20", LAST_NUMBER: "900719925474099300", CYCLE_FLAG: "N", ORDER_FLAG: "N" }] }) } as unknown as oracledb.Connection;
  const result = await visibleObjectDefinition(conn, "CAPP", "SEQ", "SEQUENCE");
  assert.match(result!.source, /START WITH 900719925474099300/);
  assert.match(result!.source, /MAXVALUE 9999999999999999999999999999/);
  assert.match(result!.sourceNote, /cache boundary/);
});

test("index fallback uses visible expressions and synonym fallback preserves qualified targets", async () => {
  const { visibleObjectDefinition } = await import("./objectDefinition.ts");
  const conn = { execute: async (sql: string) => {
    if (sql.includes("FROM all_indexes")) return { rows: [{ INDEX_TYPE: "FUNCTION-BASED NORMAL", UNIQUENESS: "UNIQUE", TABLE_OWNER: "CAPP", TABLE_NAME: "T" }] };
    if (sql.includes("FROM all_ind_columns")) return { rows: [{ COLUMN_NAME: "SYS_NC0001$", COLUMN_POSITION: 1, DESCEND: "DESC" }] };
    if (sql.includes("FROM all_ind_expressions")) return { rows: [{ COLUMN_EXPRESSION: 'UPPER("NAME")', COLUMN_POSITION: 1 }] };
    if (sql.includes("FROM all_synonyms")) return { rows: [{ TABLE_OWNER: "Other.Owner", TABLE_NAME: 'T"Name', DB_LINK: null }] };
    if (sql.includes("GET_DDL")) throw new Error("ORA-31603: metadata restricted");
    throw new Error("Unexpected query");
  } } as unknown as oracledb.Connection;
  assert.match((await visibleObjectDefinition(conn, "CAPP", "IDX", "INDEX"))!.source, /CREATE UNIQUE INDEX "CAPP"\."IDX" ON "CAPP"\."T" \(UPPER\("NAME"\) DESC\)/);
  assert.match((await visibleObjectDefinition(conn, "CAPP", "SYN", "SYNONYM"))!.source, /FOR "Other.Owner"\."T""Name"/);
});

test("catalog role retrieves package and type bodies when ALL_SOURCE exposes only specifications", async () => {
  const { ownedObjectSource } = await import("./ownedObjectSource.ts");
  for (const type of ["PACKAGE", "TYPE"]) {
    const calls: { sql: string; binds: Record<string, string> }[] = [];
    const conn = { execute: async (sql: string, binds: Record<string, string>) => {
      calls.push({ sql, binds });
      if (sql.includes("FROM all_objects")) return { rows: [{ OWNER: "CAPP", OBJECT_TYPE: type, STATUS: "VALID", OBJECT_ID: 1 }] };
      if (sql.includes("FROM all_source")) return { rows: binds.kind === type ? [{ TEXT: `${type} PKG AS END;` }] : [] };
      if (sql.includes("GET_DDL")) {
        assert.equal(binds.kind, `${type}_BODY`);
        assert.equal(binds.owner, "CAPP"); assert.equal(binds.name, "PKG");
        return { rows: [{ DDL: `CREATE OR REPLACE ${type} BODY "CAPP"."PKG" AS END;` }] };
      }
      throw new Error("Unexpected query");
    } } as unknown as oracledb.Connection;
    const result = await ownedObjectSource(conn, "CAPP", "PKG", type);
    assert.equal(result.error, undefined);
    assert.match(result.source!, /CREATE OR REPLACE/);
    assert.match(result.bodySource!, new RegExp(`${type} BODY "CAPP"`));
    assert.equal(calls.filter(call => call.sql.includes("GET_DDL")).length, 1);
  }
});

test("object details keep statistics, trigger state and compiler messages scoped to the resolved object", async () => {
  const { withObjectDetails } = await import("./objectProperties.ts");
  const calls: Record<string, unknown>[] = [];
  const conn = { execute: async (sql: string, binds: Record<string, unknown>) => {
    calls.push(binds);
    if (sql.includes("FROM all_tables")) return { rows: [{ NUM_ROWS: 0, LAST_ANALYZED: "2026-12-01 13:00:00" }] };
    if (sql.includes("FROM sys.dba_errors")) {
      return { rows: [{ ERROR_COUNT: binds.kind === "PACKAGE BODY" ? 2 : 0, WARNING_COUNT: 1 }] };
    }
    if (sql.includes("FROM all_triggers")) {
      return { rows: [{ STATUS: "DISABLED", TRIGGERING_EVENT: "INSERT OR UPDATE", TABLE_OWNER: "Source", TABLE_NAME: "Sales" }] };
    }
    throw new Error("Unexpected metadata query");
  } } as unknown as oracledb.Connection;
  const load = (type: string) => withObjectDetails(conn, "Mixed.Name", {
    owner: "Mixed.Owner", type, status: "VALID", objectId: 7, created: null, lastDdlTime: null,
  });

  assert.deepEqual((await load("TABLE")).tableStatistics, { estimatedRows: 0, lastAnalyzed: "2026-12-01 13:00:00" });
  assert.deepEqual((await load("PACKAGE")).compilerDiagnostics, { errors: 0, warnings: 1 });
  assert.deepEqual((await load("PACKAGE BODY")).compilerDiagnostics, { errors: 2, warnings: 1 });
  const trigger = await load("TRIGGER");
  assert.equal(trigger.status, "VALID");
  assert.deepEqual(trigger.triggerDetails, { state: "DISABLED", event: "INSERT OR UPDATE", target: "Source.Sales" });
  assert.deepEqual(calls, [
    { owner: "Mixed.Owner", name: "Mixed.Name" },
    { owner: "Mixed.Owner", name: "Mixed.Name", kind: "PACKAGE" },
    { owner: "Mixed.Owner", name: "Mixed.Name", kind: "PACKAGE BODY" },
    { owner: "Mixed.Owner", name: "Mixed.Name" },
  ]);
});

test("compiler diagnostics fall back to owner-scoped Oracle catalog views", async () => {
  const { withObjectDetails } = await import("./objectProperties.ts");
  const properties = { owner: "APP", type: "PACKAGE BODY", status: "INVALID", objectId: 7, created: null, lastDdlTime: null };
  for (const readableView of ["dba_errors", "all_errors", "user_errors", undefined]) {
    const queried: string[] = [];
    const conn = { execute: async (sql: string, binds: Record<string, unknown>) => {
      assert.deepEqual(binds, { owner: "APP", name: "PKG", kind: "PACKAGE BODY" });
      const view = sql.match(/FROM sys\.(\w+)/)?.[1];
      assert.ok(view);
      queried.push(view);
      if (view === "user_errors") assert.match(sql, /WHERE USER = :owner/);
      if (view === readableView) return { rows: [{ ERROR_COUNT: 3, WARNING_COUNT: 0 }] };
      // This connection could also read ALL_ERRORS, but it hides the foreign body.
      if (view === "all_errors" && readableView === "dba_errors") return { rows: [{ ERROR_COUNT: 0, WARNING_COUNT: 0 }] };
      throw new Error("ORA-00942: table or view does not exist");
    } } as unknown as oracledb.Connection;
    const result = await withObjectDetails(conn, "PKG", properties);
    const fallbackOrder = ["dba_errors", "all_errors", "user_errors"];
    assert.deepEqual(queried, fallbackOrder.slice(0, readableView ? fallbackOrder.indexOf(readableView) + 1 : undefined));
    assert.deepEqual(result.compilerDiagnostics, readableView ? { errors: 3, warnings: 0 } : undefined);
  }
});
