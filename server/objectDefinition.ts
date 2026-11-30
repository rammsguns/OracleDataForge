import oracledb from "oracledb";
import { visibleTableDefinition } from "./tableDefinition.ts";
type Row = Record<string, unknown>;
const qi = (value: unknown) => `"${String(value).replace(/"/g, '""')}"`;
const clean = (value: unknown) => String(value ?? "").replace(/[\r\n]+/g, " ");
export interface VisibleDefinition { source: string; sourceNote: string }
const reconstructed = (source: string, detail: string): VisibleDefinition => ({
  source: `-- Reconstructed from visible dictionary metadata for inspection.\n-- ${detail}\n${source}`,
  sourceNote: `Reconstructed definition. ${detail}`,
});

/** Only uses metadata already visible to the authenticated Oracle connection. */
export async function visibleObjectDefinition(conn: oracledb.Connection, owner: string, name: string, type: string): Promise<VisibleDefinition | null> {
  const rows = async (sql: string) => (await conn.execute<Row>(sql, { owner, name }, { outFormat: oracledb.OUT_FORMAT_OBJECT })).rows ?? [];
  const target = `${qi(owner)}.${qi(name)}`;
  if (type === "TABLE") {
    const source = await visibleTableDefinition(conn, owner, name);
    return source ? { source, sourceNote: "Reconstructed table definition from visible metadata. Original DDL is restricted; physical attributes and other omitted details are listed in the source." } : null;
  }
  if (type === "VIEW") {
    // TEXT is LONG; TEXT_VC truncates definitions at 4,000 characters.
    const views = await rows("SELECT text, bequeath, read_only FROM all_views WHERE owner = :owner AND view_name = :name");
    if (!views[0]?.TEXT) return null;
    const columns = await rows("SELECT column_name FROM all_tab_columns WHERE owner = :owner AND table_name = :name ORDER BY column_id");
    const columnList = columns.length ? ` (${columns.map(c => qi(c.COLUMN_NAME)).join(", ")})` : "";
    const bequeath = views[0].BEQUEATH === "CURRENT_USER" ? " BEQUEATH CURRENT_USER" : "";
    return reconstructed(`CREATE OR REPLACE VIEW ${target}${columnList}${bequeath} AS\n${String(views[0].TEXT).trim().replace(/;\s*$/, "")};`,
      "View query and visible column names; editioning, object-view clauses, constraints, grants and other original attributes may be omitted.");
  }
  if (type === "MATERIALIZED VIEW") {
    const views = await rows("SELECT query FROM all_mviews WHERE owner = :owner AND mview_name = :name");
    return views[0]?.QUERY ? reconstructed(`CREATE MATERIALIZED VIEW ${target} AS\n${String(views[0].QUERY).trim().replace(/;\s*$/, "")};`,
      "Materialized view query only; build, refresh, query rewrite, storage and other original options are omitted.") : null;
  }
  if (type === "SEQUENCE") {
    const sequences = await rows(`SELECT TO_CHAR(min_value) AS min_value, TO_CHAR(max_value) AS max_value,
      TO_CHAR(increment_by) AS increment_by, TO_CHAR(cache_size) AS cache_size, TO_CHAR(last_number) AS last_number,
      cycle_flag, order_flag FROM all_sequences WHERE sequence_owner = :owner AND sequence_name = :name`);
    const r = sequences[0]; if (!r) return null;
    const number = (key: string) => { const value = String(r[key]); if (!/^-?\d+$/.test(value)) throw new Error(`Sequence ${key} is not visible as an exact integer.`); return value; };
    return reconstructed(`CREATE SEQUENCE ${target}\n  START WITH ${number("LAST_NUMBER")}\n  INCREMENT BY ${number("INCREMENT_BY")}\n  MINVALUE ${number("MIN_VALUE")}\n  MAXVALUE ${number("MAX_VALUE")}\n  ${number("CACHE_SIZE") === "0" ? "NOCACHE" : `CACHE ${number("CACHE_SIZE")}`}\n  ${r.CYCLE_FLAG === "Y" ? "CYCLE" : "NOCYCLE"}\n  ${r.ORDER_FLAG === "Y" ? "ORDER" : "NOORDER"};`,
      "START WITH uses the dictionary LAST_NUMBER cache boundary, not the original start or the next value. Newer sequence options are omitted.");
  }
  if (type === "SYNONYM") {
    const synonyms = await rows("SELECT table_owner, table_name, db_link FROM all_synonyms WHERE owner = :owner AND synonym_name = :name");
    const r = synonyms[0]; if (!r) return null;
    return reconstructed(`CREATE OR REPLACE ${owner === "PUBLIC" ? "PUBLIC " : ""}SYNONYM ${owner === "PUBLIC" ? qi(name) : target} FOR ${r.TABLE_OWNER ? qi(r.TABLE_OWNER) + "." : ""}${qi(r.TABLE_NAME)}${r.DB_LINK ? "@" + qi(r.DB_LINK) : ""};`, "Synonym target only; editioning attributes may be omitted.");
  }
  if (type === "INDEX") {
    const indexes = await rows("SELECT index_type, uniqueness, table_owner, table_name FROM all_indexes WHERE owner = :owner AND index_name = :name");
    const r = indexes[0]; if (!r || !["NORMAL", "NORMAL/REV", "BITMAP", "FUNCTION-BASED NORMAL", "FUNCTION-BASED BITMAP"].includes(String(r.INDEX_TYPE))) return null;
    const columns = await rows("SELECT column_name, column_position, descend FROM all_ind_columns WHERE index_owner = :owner AND index_name = :name ORDER BY column_position");
    const expressions = String(r.INDEX_TYPE).startsWith("FUNCTION-BASED") ? await rows("SELECT column_expression, column_position FROM all_ind_expressions WHERE index_owner = :owner AND index_name = :name ORDER BY column_position") : [];
    if (!columns.length) return null;
    const list = columns.map(column => {
      const expression = expressions.find(row => row.COLUMN_POSITION === column.COLUMN_POSITION)?.COLUMN_EXPRESSION;
      if (String(column.COLUMN_NAME).startsWith("SYS_NC") && !expression) throw new Error("Index expression is not visible.");
      return `${expression || qi(column.COLUMN_NAME)}${column.DESCEND === "DESC" ? " DESC" : ""}`;
    });
    return reconstructed(`CREATE ${r.UNIQUENESS === "UNIQUE" ? "UNIQUE " : ""}${String(r.INDEX_TYPE).includes("BITMAP") ? "BITMAP " : ""}INDEX ${target} ON ${qi(r.TABLE_OWNER)}.${qi(r.TABLE_NAME)} (${list.join(", ")})${r.INDEX_TYPE === "NORMAL/REV" ? " REVERSE" : ""};`,
      "Logical index columns/expressions only; partitioning, visibility, compression, storage and other original attributes are omitted.");
  }
  return null;
}

/** Explicitly reports unavailable definitions instead of inventing source or hiding properties behind ORA-31603. */
export function restrictedObjectDefinition(owner: string, name: string, type: string, properties: Row[]): VisibleDefinition {
  const sourceNote = "Original DDL / source is not visible to this connection. Showing available object properties only.";
  return { sourceNote, source: [
    `-- ${clean(type)} ${clean(qi(owner))}.${clean(qi(name))}`,
    `-- ${sourceNote}`,
    "-- Open with the object owner or a connection authorized to read its metadata to see the complete definition.",
    ...properties.map(row => `-- ${Object.entries(row).map(([key, value]) => `${clean(key)}: ${clean(value)}`).join(" | ")}`),
  ].join("\n") };
}
