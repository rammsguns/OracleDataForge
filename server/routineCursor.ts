import type { ResultSet } from "oracledb";

type CursorValue = string | number | null;

export interface RoutineCursor {
  name: string;
  columns: string[];
  rows: CursorValue[][];
  truncated: boolean;
}

/** Drain a REF CURSOR and read one extra row to tell whether any rows were omitted. */
export async function readRoutineCursor(
  name: string,
  resultSet: unknown,
  limit: number,
  into: RoutineCursor[],
  mapValue: (value: unknown) => CursorValue,
): Promise<void> {
  const cursor = resultSet as ResultSet<unknown[]> | undefined;
  if (!cursor || typeof cursor.getRows !== "function") return;

  try {
    const rows: CursorValue[][] = [];
    let truncated = false;
    while (!truncated) {
      const remaining = limit - rows.length;
      const batch = await cursor.getRows(Math.min(1_000, remaining + 1));
      // Oracle may return a short prefetch batch while the cursor still has rows.
      if (batch.length === 0) break;
      for (const row of batch.slice(0, remaining)) rows.push(row.map(mapValue));
      truncated = batch.length > remaining;
    }
    into.push({ name, columns: (cursor.metaData ?? []).map(column => column.name), rows, truncated });
  } finally {
    try { await cursor.close(); } catch { /* Cursor may already be closed. */ }
  }
}
