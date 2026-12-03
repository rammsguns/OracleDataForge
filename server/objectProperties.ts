import oracledb from "oracledb";

export interface ObjectProperties {
  owner: string;
  type: string;
  status: string;
  objectId: number;
  created: string | null;
  lastDdlTime: string | null;
  lastRefreshDate?: string | null;
  tableStatistics?: { estimatedRows: number | null; lastAnalyzed: string | null };
  compilerDiagnostics?: { errors: number; warnings: number };
  triggerDetails?: { state: string | null; event: string | null; target: string | null };
  viewDetails?: { readOnly?: boolean; references?: string[]; hasMoreReferences?: boolean };
  indexDetails?: { table: string | null; columns?: string[]; uniqueness: string | null; usability: string | null };
  jobDetails?: { lastRunStatus?: string | null; nextRunDate: string | null };
}

export function mapObjectProperties(row: Record<string, unknown>): ObjectProperties {
  return {
    owner: String(row.OWNER),
    type: String(row.OBJECT_TYPE),
    status: String(row.STATUS),
    objectId: Number(row.OBJECT_ID),
    created: row.CREATED == null ? null : String(row.CREATED),
    lastDdlTime: row.LAST_DDL_TIME == null ? null : String(row.LAST_DDL_TIME),
  };
}

type Row = Record<string, unknown>;

const nullableText = (value: unknown) => value == null ? null : String(value);
const qualifiedName = (owner: unknown, name: unknown) => owner ? `${owner}.${name}` : String(name);

export function mapTableStatistics(row: Row): NonNullable<ObjectProperties["tableStatistics"]> {
  return {
    estimatedRows: row.NUM_ROWS == null ? null : Number(row.NUM_ROWS),
    lastAnalyzed: nullableText(row.LAST_ANALYZED),
  };
}

export async function withObjectDetails(
  conn: oracledb.Connection,
  name: string,
  properties: ObjectProperties,
): Promise<ObjectProperties> {
  const { owner, type } = properties;
  const rows = async (sql: string, binds: oracledb.BindParameters = { owner, name }, maxRows = 0) => {
    try {
      return (await conn.execute<Row>(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows })).rows ?? [];
    } catch {
      // Optional dictionary metadata must not prevent opening an object's source.
      return undefined;
    }
  };

  switch (type) {
    case "TABLE": {
      const result = await rows(`SELECT num_rows, TO_CHAR(last_analyzed, 'YYYY-MM-DD HH24:MI:SS') AS last_analyzed
        FROM all_tables WHERE owner = :owner AND table_name = :name`);
      return result?.[0] ? { ...properties, tableStatistics: mapTableStatistics(result[0]) } : properties;
    }
    case "MATERIALIZED VIEW": {
      const result = await rows(`SELECT TO_CHAR(last_refresh_date, 'YYYY-MM-DD HH24:MI:SS') AS last_refresh_date
        FROM all_mviews WHERE owner = :owner AND mview_name = :name`);
      return result?.[0] ? { ...properties, lastRefreshDate: nullableText(result[0].LAST_REFRESH_DATE) } : properties;
    }
    case "PACKAGE":
    case "PACKAGE BODY":
    case "PROCEDURE":
    case "FUNCTION": {
      const counts = `SELECT COUNT(CASE WHEN attribute = 'ERROR' THEN 1 END) AS error_count,
        COUNT(CASE WHEN attribute = 'WARNING' THEN 1 END) AS warning_count`;
      const binds = { owner, name, kind: type };
      // Catalog access can expose a body in DBA_ERRORS that ALL_ERRORS filters out.
      const diagnostics = (await rows(`${counts}
        FROM sys.dba_errors WHERE owner = :owner AND name = :name AND type = :kind`, binds))?.[0]
        ?? (await rows(`${counts}
          FROM sys.all_errors WHERE owner = :owner AND name = :name AND type = :kind`, binds))?.[0]
        ?? (await rows(`SELECT error_count, warning_count FROM (
          ${counts} FROM sys.user_errors WHERE name = :name AND type = :kind
        ) WHERE USER = :owner`, binds))?.[0];
      return diagnostics ? {
        ...properties,
        compilerDiagnostics: { errors: Number(diagnostics.ERROR_COUNT), warnings: Number(diagnostics.WARNING_COUNT) },
      } : properties;
    }
    case "TRIGGER": {
      const trigger = (await rows(`SELECT status, triggering_event, table_owner, table_name, base_object_type
        FROM all_triggers WHERE owner = :owner AND trigger_name = :name`))?.[0];
      if (!trigger) return properties;
      return {
        ...properties,
        triggerDetails: {
          state: nullableText(trigger.STATUS),
          event: nullableText(trigger.TRIGGERING_EVENT),
          target: trigger.TABLE_NAME
            ? qualifiedName(trigger.TABLE_OWNER, trigger.TABLE_NAME)
            : nullableText(trigger.BASE_OBJECT_TYPE),
        },
      };
    }
    case "VIEW": {
      const view = (await rows("SELECT read_only FROM all_views WHERE owner = :owner AND view_name = :name"))?.[0];
      const referenceLimit = 6;
      const references = await rows(`SELECT DISTINCT referenced_owner, referenced_name, referenced_link_name
        FROM all_dependencies WHERE owner = :owner AND name = :name AND type = 'VIEW'
          AND referenced_name IS NOT NULL AND referenced_type <> 'NON-EXISTENT'
        ORDER BY referenced_owner, referenced_name, referenced_link_name`, { owner, name }, referenceLimit + 1);
      return {
        ...properties,
        viewDetails: {
          readOnly: view?.READ_ONLY === "Y" ? true : view?.READ_ONLY === "N" ? false : undefined,
          references: references?.slice(0, referenceLimit).map(row =>
            qualifiedName(row.REFERENCED_OWNER, row.REFERENCED_NAME) +
            (row.REFERENCED_LINK_NAME ? `@${row.REFERENCED_LINK_NAME}` : "")),
          hasMoreReferences: references && references.length > referenceLimit,
        },
      };
    }
    case "INDEX": {
      const index = (await rows(`SELECT table_owner, table_name, index_type, uniqueness, status, partitioned
        FROM all_indexes WHERE owner = :owner AND index_name = :name`))?.[0];
      if (!index) return properties;
      const columns = await rows(`SELECT column_name, column_position, descend FROM all_ind_columns
        WHERE index_owner = :owner AND index_name = :name ORDER BY column_position`);
      const expressions = String(index.INDEX_TYPE).startsWith("FUNCTION-BASED") && columns?.length
        ? await rows(`SELECT column_position, column_expression FROM all_ind_expressions
            WHERE index_owner = :owner AND index_name = :name`)
        : undefined;
      let usability = index.STATUS === "VALID" ? "USABLE" : nullableText(index.STATUS);
      if (index.PARTITIONED === "YES") {
        const partitions = (await rows(`SELECT COUNT(*) AS total_count,
          COUNT(CASE WHEN status = 'UNUSABLE' THEN 1 END) AS unusable_count
          FROM (
            SELECT status FROM all_ind_partitions
              WHERE index_owner = :owner AND index_name = :name AND composite = 'NO'
            UNION ALL
            SELECT status FROM all_ind_subpartitions WHERE index_owner = :owner AND index_name = :name
          )`))?.[0];
        if (!partitions?.TOTAL_COUNT) usability = null;
        else if (Number(partitions.UNUSABLE_COUNT) > 0) {
          usability = `${partitions.UNUSABLE_COUNT} of ${partitions.TOTAL_COUNT} partitions/subpartitions unusable`;
        } else usability = "ALL PARTITIONS USABLE";
      }
      return {
        ...properties,
        indexDetails: {
          table: index.TABLE_NAME ? qualifiedName(index.TABLE_OWNER, index.TABLE_NAME) : null,
          columns: columns?.map(column => {
            const expression = expressions?.find(row => row.COLUMN_POSITION === column.COLUMN_POSITION)?.COLUMN_EXPRESSION;
            return `${expression ?? column.COLUMN_NAME}${column.DESCEND === "DESC" ? " DESC" : ""}`;
          }),
          uniqueness: nullableText(index.UNIQUENESS),
          usability,
        },
      };
    }
    case "JOB": {
      const job = (await rows(`SELECT TO_CHAR(next_run_date, 'YYYY-MM-DD HH24:MI:SS TZH:TZM') AS next_run_date
        FROM all_scheduler_jobs WHERE owner = :owner AND job_name = :name AND job_subname IS NULL`))?.[0];
      if (!job) return properties;
      const runs = await rows(`SELECT status FROM all_scheduler_job_run_details
        WHERE owner = :owner AND job_name = :name AND job_subname IS NULL
        ORDER BY log_date DESC, log_id DESC`, { owner, name }, 1);
      return {
        ...properties,
        jobDetails: { lastRunStatus: runs && nullableText(runs[0]?.STATUS), nextRunDate: nullableText(job.NEXT_RUN_DATE) },
      };
    }
    default:
      return properties;
  }
}
