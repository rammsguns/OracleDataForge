import oracledb from "oracledb";
type Row = Record<string, unknown>;
const qi = (name: unknown) => `"${String(name).replace(/"/g, '""')}"`;

/** A logical inspection definition; physical attributes require DBMS_METADATA privileges. */
export async function visibleTableDefinition(conn: oracledb.Connection, owner: string, name: string): Promise<string | null> {
  const rows = async (sql: string) => (await conn.execute<Row>(sql, { owner, name }, { outFormat: oracledb.OUT_FORMAT_OBJECT })).rows ?? [];
  const columns = await rows(`SELECT column_name, data_type, data_type_owner, data_length, char_length, char_used,
    data_precision, data_scale, nullable, data_default, virtual_column, identity_column, default_on_null, hidden_column
    FROM all_tab_cols WHERE owner = :owner AND table_name = :name AND user_generated = 'YES' ORDER BY internal_column_id`);
  if (!columns.length) return null;
  const identities = columns.some(c => c.IDENTITY_COLUMN === "YES") ? await rows(`SELECT column_name, generation_type FROM all_tab_identity_cols
    WHERE owner = :owner AND table_name = :name`) : [];
  const definitions = columns.map(column => {
    let type = String(column.DATA_TYPE);
    if (column.DATA_TYPE_OWNER) type = `${qi(column.DATA_TYPE_OWNER)}.${qi(type)}`;
    else if (["VARCHAR2", "VARCHAR", "CHAR"].includes(type)) type += `(${column.CHAR_USED === "C" ? column.CHAR_LENGTH : column.DATA_LENGTH} ${column.CHAR_USED === "C" ? "CHAR" : "BYTE"})`;
    else if (["NVARCHAR2", "NCHAR"].includes(type)) type += `(${column.CHAR_LENGTH})`;
    else if (type === "RAW") type += `(${column.DATA_LENGTH})`;
    else if (type === "NUMBER" && (column.DATA_PRECISION != null || column.DATA_SCALE != null)) type += `(${column.DATA_PRECISION ?? "*"}${column.DATA_SCALE != null ? `,${column.DATA_SCALE}` : ""})`;
    else if (type === "FLOAT" && column.DATA_PRECISION != null) type += `(${column.DATA_PRECISION})`;
    const expression = column.DATA_DEFAULT == null ? "" : String(column.DATA_DEFAULT).trim();
    let definition = `${qi(column.COLUMN_NAME)} ${type}`;
    if (column.VIRTUAL_COLUMN === "YES") {
      if (!expression) throw new Error(`Virtual expression for ${column.COLUMN_NAME} is not visible.`);
      definition = `${qi(column.COLUMN_NAME)} GENERATED ALWAYS AS (${expression}) VIRTUAL`;
    } else if (column.IDENTITY_COLUMN === "YES") {
      const identity = identities.find(row => row.COLUMN_NAME === column.COLUMN_NAME);
      if (!identity || !["ALWAYS", "BY DEFAULT", "BY DEFAULT ON NULL"].includes(String(identity.GENERATION_TYPE))) throw new Error(`Identity definition for ${column.COLUMN_NAME} is not visible.`);
      definition += ` GENERATED ${identity.GENERATION_TYPE} AS IDENTITY`;
    } else if (expression) definition += ` DEFAULT${column.DEFAULT_ON_NULL === "YES" ? " ON NULL" : ""} ${expression}`;
    if (column.HIDDEN_COLUMN === "YES") definition += " INVISIBLE";
    if (column.NULLABLE === "N") definition += " NOT NULL";
    return definition;
  });
  const constraints = await rows(`SELECT constraint_name, constraint_type, search_condition, r_owner, r_constraint_name,
    delete_rule, status, deferrable, deferred, validated, generated FROM all_constraints
    WHERE owner = :owner AND table_name = :name AND constraint_type IN ('P','U','R','C') ORDER BY constraint_name`);
  const constraintColumns = await rows(`SELECT constraint_name, column_name, position FROM all_cons_columns
    WHERE owner = :owner AND table_name = :name ORDER BY constraint_name, position`);
  const references = constraints.some(c => c.CONSTRAINT_TYPE === "R") ? await rows(`SELECT c.constraint_name, r.owner AS ref_owner, r.table_name AS ref_table,
    rc.column_name AS ref_column, rc.position FROM all_constraints c
    JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
    JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name
    WHERE c.owner = :owner AND c.table_name = :name AND c.constraint_type = 'R'
    ORDER BY c.constraint_name, rc.position`) : [];
  const omissions: string[] = [];
  for (const constraint of constraints) {
    const cols = constraintColumns.filter(row => row.CONSTRAINT_NAME === constraint.CONSTRAINT_NAME).map(row => qi(row.COLUMN_NAME)).join(", ");
    let clause = "";
    switch (constraint.CONSTRAINT_TYPE) {
      case "P": case "U":
        if (!cols) { omissions.push(`Constraint ${qi(constraint.CONSTRAINT_NAME)}: columns unavailable.`); continue; }
        clause = `${constraint.CONSTRAINT_TYPE === "P" ? "PRIMARY KEY" : "UNIQUE"} (${cols})`; break;
      case "R": {
        const refs = references.filter(row => row.CONSTRAINT_NAME === constraint.CONSTRAINT_NAME);
        if (!cols || !refs.length) { omissions.push(`Foreign key ${qi(constraint.CONSTRAINT_NAME)}: referenced definition unavailable.`); continue; }
        clause = `FOREIGN KEY (${cols}) REFERENCES ${qi(refs[0].REF_OWNER)}.${qi(refs[0].REF_TABLE)} (${refs.map(row => qi(row.REF_COLUMN)).join(", ")})`;
        if (["CASCADE", "SET NULL"].includes(String(constraint.DELETE_RULE))) clause += ` ON DELETE ${constraint.DELETE_RULE}`;
        break;
      }
      case "C": {
        const condition = constraint.SEARCH_CONDITION == null ? "" : String(constraint.SEARCH_CONDITION).trim();
        if (!condition) { omissions.push(`Check constraint ${qi(constraint.CONSTRAINT_NAME)}: expression unavailable.`); continue; }
        if (constraint.GENERATED === "GENERATED NAME" && /^"(?:[^"]|"")+" IS NOT NULL$/i.test(condition)) continue;
        clause = `CHECK (${condition})`; break;
      }
    }
    if (constraint.DEFERRABLE === "DEFERRABLE") clause += ` DEFERRABLE INITIALLY ${constraint.DEFERRED === "DEFERRED" ? "DEFERRED" : "IMMEDIATE"}`;
    clause += constraint.STATUS === "DISABLED" ? " DISABLE" : " ENABLE";
    clause += constraint.VALIDATED === "NOT VALIDATED" ? " NOVALIDATE" : " VALIDATE";
    definitions.push(`CONSTRAINT ${qi(constraint.CONSTRAINT_NAME)} ${clause}`);
  }
  const target = `${qi(owner)}.${qi(name)}`;
  return [
    "-- Reconstructed logical definition from visible ALL_* dictionary views.",
    "-- DBMS_METADATA did not provide the original DDL. For inspection; not a complete recreation script.",
    "-- Physical/storage/partitioning attributes, indexes, grants, identity options and comments are omitted.",
    ...omissions.map(message => `-- Omitted: ${message.replace(/[\r\n]+/g, " ")}`),
    `CREATE TABLE ${target} (\n  ${definitions.join(",\n  ")}\n);`,
  ].join("\n");
}
