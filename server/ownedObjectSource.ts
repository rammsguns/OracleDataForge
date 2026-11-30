import { visibleObjectDefinition, restrictedObjectDefinition } from "./objectDefinition.ts";
import oracledb from "oracledb";
interface ObjectSource {
  sourceNote?: string; owner?: string; name: string; type: string | null; source: string | null; bodySource?: string | null; error?: string;
  properties?: { owner: string; type: string; status: string; objectId: number; created: string | null; lastDdlTime: string | null }[];
}

type Row = Record<string, unknown>;
const metadataTypes: Record<string, string> = {
  "DATABASE LINK": "DB_LINK", JOB: "PROCOBJ", PROGRAM: "PROCOBJ", SCHEDULE: "PROCOBJ", "JOB CLASS": "PROCOBJ", QUEUE: "AQ_QUEUE",
  PACKAGE: "PACKAGE_SPEC", TYPE: "TYPE_SPEC",
};
const codeTypes = new Set(["PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE BODY", "TRIGGER", "TYPE", "TYPE BODY", "JAVA SOURCE"]);

/** Exact dictionary names and explicit owner binds prevent falling back to a namesake in the login schema. */
export async function ownedObjectSource(conn: oracledb.Connection, owner: string, name: string, type: string): Promise<ObjectSource> {
  const rows = async (sql: string, binds: oracledb.BindParameters) => {
    const result = await conn.execute<Row>(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchInfo: { DDL: { type: oracledb.STRING } } });
    return result.rows ?? [];
  };
  const properties = await rows(`SELECT owner, object_type, status, object_id,
    TO_CHAR(created, 'YYYY-MM-DD HH24:MI:SS') AS created,
    TO_CHAR(last_ddl_time, 'YYYY-MM-DD HH24:MI:SS') AS last_ddl_time
    FROM all_objects WHERE owner = :owner AND object_name = :name
      AND (object_type = :kind OR object_type = :bodykind) ORDER BY object_type`,
    { owner, name, kind: type, bodykind: type === "PACKAGE" || type === "TYPE" ? `${type} BODY` : type });
  const result: ObjectSource = { owner, name, type, source: null, properties: properties.map(row => ({
    owner: String(row.OWNER), type: String(row.OBJECT_TYPE), status: String(row.STATUS), objectId: Number(row.OBJECT_ID),
    created: row.CREATED == null ? null : String(row.CREATED), lastDdlTime: row.LAST_DDL_TIME == null ? null : String(row.LAST_DDL_TIME),
  })) };
  if (!properties.some(row => row.OBJECT_TYPE === type)) return { ...result, error: `${owner}.${name} (${type}) is not visible to this connection.` };
  const restricted = (error: unknown) => /ORA-(31603|01031|00942|31600|31604)/.test((error as Error).message);
  try {
    if (codeTypes.has(type)) {
      const source = async (kind: string) => {
        try {
          const lines = await rows("SELECT text FROM all_source WHERE owner = :owner AND name = :name AND type = :kind ORDER BY line", { owner, name, kind });
          if (!lines.length) return null;
          const text = lines.map(row => String(row.TEXT ?? "")).join("");
          return type === "JAVA SOURCE" ? text : `CREATE OR REPLACE ${text}`;
        } catch (error) { if (restricted(error)) return null; throw error; }
      };
      result.source = await source(type);
      if (type === "PACKAGE" || type === "TYPE") {
        result.bodySource = await source(`${type} BODY`);
        // Catalog access can expose GET_DDL even while ALL_SOURCE hides foreign bodies.
        if (!result.bodySource) {
          try {
            const bodyDdl = await rows("SELECT DBMS_METADATA.GET_DDL(:kind, :name, :owner) AS ddl FROM dual", {
              kind: `${type}_BODY`, name, owner,
            });
            result.bodySource = bodyDdl[0]?.DDL == null ? null : String(bodyDdl[0].DDL).trim();
          } catch (error) { if (!restricted(error)) throw error; }
        }
        const hasBody = properties.some(row => row.OBJECT_TYPE === `${type} BODY`);
        if (hasBody && !result.bodySource) result.sourceNote = "Specification is visible; body source is not visible to this connection.";
        if (!result.source && result.bodySource) Object.assign(result, restrictedObjectDefinition(owner, name, type, properties));
      }
    }
    if (!result.source) {
      try {
        const ddl = await rows("SELECT DBMS_METADATA.GET_DDL(:kind, :name, :owner) AS ddl FROM dual", {
          kind: metadataTypes[type] ?? type.replace(/\s+/g, "_"), name, owner,
        });
        result.source = ddl[0]?.DDL == null ? null : String(ddl[0].DDL).trim();
      } catch (error) { if (!restricted(error)) throw error; }
    }
    if (!result.source) {
      try { Object.assign(result, await visibleObjectDefinition(conn, owner, name, type) ?? restrictedObjectDefinition(owner, name, type, properties)); }
      catch (error) {
        if (!restricted(error)) throw error;
        Object.assign(result, restrictedObjectDefinition(owner, name, type, properties));
      }
    }
  } catch (error) {
    result.error = `Could not read ${owner}.${name} (${type}). ${(error as Error).message}`;
  }
  return result;
}

/** Supports older unqualified object tabs while refusing to guess between owners. */
export async function visibleOwnedObjectSource(conn: oracledb.Connection, name: string, type?: string): Promise<ObjectSource | null> {
  const result = await conn.execute<Row>(
    `SELECT DISTINCT owner, object_name, object_type FROM all_objects
      WHERE owner <> USER AND object_name IN (:exactname, :uppername)
        AND object_type NOT IN ('PACKAGE BODY', 'TYPE BODY')
        AND (:kind IS NULL OR object_type = :kind)
      ORDER BY object_name, owner, object_type`,
    { exactname: name, uppername: name.toUpperCase(), kind: type || "" },
    { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1000 });
  const rows = result.rows ?? [];
  const exact = rows.filter(row => row.OBJECT_NAME === name);
  let matches = exact.length ? exact : rows;
  // A materialized view also has a TABLE container with the same owner and name.
  matches = matches.filter(row => row.OBJECT_TYPE !== "TABLE" || !matches.some(other => other.OWNER === row.OWNER && other.OBJECT_NAME === row.OBJECT_NAME && other.OBJECT_TYPE === "MATERIALIZED VIEW"));
  if (!matches.length) return null;
  if (matches.length > 1) return { name, type: type ?? null, source: null,
    error: `Multiple visible objects match ${name}. Open the object under its schema in Other Users.` };
  const object = matches[0];
  return ownedObjectSource(conn, String(object.OWNER), String(object.OBJECT_NAME), String(object.OBJECT_TYPE));
}
