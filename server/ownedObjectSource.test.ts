import assert from "node:assert/strict";
import test from "node:test";
import type oracledb from "oracledb";
import { resolveObjectReference, resolveRoutineReference } from "./ownedObjectSource.ts";

test("object resolution binds the requested type and retains exact owner qualification", async () => {
  const conn = {
    async execute(sql: string, binds: Record<string, string>) {
      assert.match(sql, /object_type = :object_type/);
      assert.equal(binds.explicit_owner, "APP");
      assert.equal(binds.explicit_name, "ORDER_LOG");
      assert.equal(binds.local_name, "");
      assert.equal(binds.object_type, "INDEX");
      return { rows: [{ OWNER: "APP", OBJECT_NAME: "ORDER_LOG", OBJECT_TYPE: "INDEX" }] };
    },
  } as unknown as oracledb.Connection;
  assert.deepEqual(await resolveObjectReference(conn, ["APP", "ORDER_LOG"], "", "INDEX"),
    { owner: "APP", name: "ORDER_LOG", type: "INDEX" });
});

test("an unqualified SQL reference filters other namespaces before preferring the local owner", async () => {
  const conn = {
    async execute(sql: string, binds: Record<string, string>) {
      if (sql.includes("FROM all_synonyms")) {
        assert.deepEqual(binds, { owner: "PUBLIC", name: "ORDERS" });
        return { rows: [{ TABLE_OWNER: "SHOP", TABLE_NAME: "CUSTOMER_ORDERS" }] };
      }
      const allowedTypes = sql.match(/:object_type IS NOT NULL OR object_type IN\s*\(([^)]+)\)/)?.[1];
      assert.ok(allowedTypes);
      assert.ok(allowedTypes.includes("'SYNONYM'"));
      assert.ok(!allowedTypes.includes("'INDEX'"));
      assert.equal(binds.object_type, "");
      return { rows: binds.explicit_owner === "SHOP"
        ? [{ OWNER: "SHOP", OBJECT_NAME: "CUSTOMER_ORDERS", OBJECT_TYPE: "TABLE" }]
        : [{ OWNER: "PUBLIC", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "SYNONYM" }] };
    },
  } as unknown as oracledb.Connection;
  assert.deepEqual(await resolveObjectReference(conn, ["ORDERS"], "APP"),
    { owner: "SHOP", name: "CUSTOMER_ORDERS", type: "TABLE" });
});

test("routine lookup verifies cross-schema package members and keeps standalone routines distinct", async () => {
  const objects = [
    { OWNER: "APP", OBJECT_NAME: "REPORTS", OBJECT_TYPE: "PACKAGE" },
    { OWNER: "APP", OBJECT_NAME: "Score", OBJECT_TYPE: "FUNCTION" },
    { OWNER: "PUBLIC", OBJECT_NAME: "RPT", OBJECT_TYPE: "SYNONYM" },
  ];
  const conn = {
    async execute(sql: string, binds: Record<string, string>) {
      if (sql.includes("FROM all_procedures")) {
        return { rows: binds.owner === "APP" && binds.name === "REPORTS" && binds.member === "Run" ? [[1]] : [] };
      }
      if (sql.includes("FROM all_synonyms")) {
        assert.deepEqual(binds, { owner: "PUBLIC", name: "RPT" });
        return { rows: [{ TABLE_OWNER: "APP", TABLE_NAME: "REPORTS" }] };
      }
      assert.match(sql, /FROM all_objects/);
      return { rows: objects.filter(row => {
        const type = row.OBJECT_TYPE === "SYNONYM" || row.OBJECT_TYPE === (binds.callable === "package" ? "PACKAGE" : "FUNCTION");
        const explicit = row.OWNER === binds.explicit_owner && row.OBJECT_NAME === binds.explicit_name;
        const local = row.OBJECT_NAME === binds.local_name && [binds.scope_owner || "LOGIN", "PUBLIC"].includes(row.OWNER);
        return type && (explicit || local);
      }) };
    },
  } as unknown as oracledb.Connection;
  const member = { owner: "APP", name: "REPORTS", type: "PACKAGE", member: "Run" };
  assert.deepEqual(await resolveRoutineReference(conn, ["APP", "REPORTS", "Run"]), member);
  assert.deepEqual(await resolveRoutineReference(conn, ["REPORTS", "Run"], "APP"), member);
  assert.deepEqual(await resolveRoutineReference(conn, ["RPT", "Run"]), member);
  assert.deepEqual(await resolveRoutineReference(conn, ["Run"], "APP", "REPORTS"), member);
  assert.deepEqual(await resolveRoutineReference(conn, ["APP", "Score"]), { owner: "APP", name: "Score", type: "FUNCTION" });
  assert.equal(await resolveRoutineReference(conn, ["APP", "REPORTS", "RUN"]), null);
});
