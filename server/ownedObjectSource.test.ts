import assert from "node:assert/strict";
import test from "node:test";
import type oracledb from "oracledb";
import { resolveRoutineReference } from "./ownedObjectSource.ts";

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
