import oracledb from "oracledb";
import type { ConnectionRole } from "./connectionRole.ts";

interface PoolState {
  opening: Promise<oracledb.Pool>;
  closing?: Promise<boolean>;
}

// Keep driver state beside the saved connection so it never enters registry JSON.
const pools = new WeakMap<object, PoolState>();

export async function getOraPool(connection: object, options: () => oracledb.PoolAttributes): Promise<oracledb.Pool> {
  let state = pools.get(connection);
  if (!state) {
    const opening = oracledb.createPool(options()).catch(error => {
      // A disconnect owns clearing the entry while it waits for creation to settle.
      if (!pools.get(connection)?.closing) pools.delete(connection);
      throw error;
    });
    state = { opening };
    pools.set(connection, state);
  }
  if (!state.closing) {
    const pool = await state.opening;
    if (!state.closing) return pool;
  }
  throw new Error("The Oracle connection is closing. Try again.");
}

export async function closeOraPool(connection: object): Promise<boolean> {
  const state = pools.get(connection);
  if (!state) return false;
  state.closing ??= state.opening.then(async pool => {
    try {
      await pool.close(0);
    } catch { /* already closed */ }
    return true;
  }, () => false).finally(() => { pools.delete(connection); });
  return state.closing;
}

export function setOraSessionModule(conn: oracledb.Connection): oracledb.Connection {
  conn.module = "SQL Developer";
  return conn;
}

export async function testOracleConnection(options: oracledb.ConnectionAttributes, role: ConnectionRole): Promise<string> {
  const conn = await oracledb.getConnection(options);
  let probeSucceeded = false;
  try {
    setOraSessionModule(conn);
    await conn.execute("SELECT 1 FROM dual");
    const version = conn.oracleServerVersionString;
    probeSucceeded = true;
    // Naming the role back is how the user sees that SYS picked up SYSDBA without being asked.
    return `Oracle Database ${version}${role === "default" ? "" : ` (as ${role})`}`;
  } finally {
    try {
      await conn.close();
    } catch (error) {
      if (probeSucceeded) throw error;
    }
  }
}
