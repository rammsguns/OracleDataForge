import assert from "node:assert/strict";
import test from "node:test";
import oracledb from "oracledb";
import { closeOraPool, getOraPool, testOracleConnection } from "./oracleConnection.ts";

const poolOptions = () => ({ poolMin: 0, poolMax: 4 });

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

test("concurrent checkouts share a single pool for the saved connection", async t => {
  const connection = {};
  const opening = gate();
  const closed: number[] = [];
  const createPool = t.mock.method(oracledb, "createPool", async () => {
    await opening.waiting;
    return { close: async (drainTime: number) => { closed.push(drainTime); } } as unknown as oracledb.Pool;
  });

  const first = getOraPool(connection, poolOptions);
  const second = getOraPool(connection, poolOptions);
  opening.release();
  const [pool, concurrentPool] = await Promise.all([first, second]);

  assert.equal(createPool.mock.callCount(), 1);
  assert.equal(concurrentPool, pool);
  assert.equal(await getOraPool(connection, poolOptions), pool);
  assert.equal(await closeOraPool(connection), true);
  assert.deepEqual(closed, [0]);
  assert.equal(await closeOraPool(connection), false);
});

test("a failed pool creation rejects all waiters and the next checkout retries", async t => {
  const connection = {};
  const failure = new Error("pool creation failed");
  let fail = true;
  const pool = {} as oracledb.Pool;
  const createPool = t.mock.method(oracledb, "createPool", async () => {
    if (fail) throw failure;
    return pool;
  });

  const first = getOraPool(connection, poolOptions);
  const second = getOraPool(connection, poolOptions);
  await Promise.all([assert.rejects(first, error => error === failure), assert.rejects(second, error => error === failure)]);
  assert.equal(createPool.mock.callCount(), 1);

  fail = false;
  assert.equal(await getOraPool(connection, poolOptions), pool);
  assert.equal(createPool.mock.callCount(), 2);
});

test("disconnect drains a pool still opening and a later checkout gets a fresh pool", async t => {
  const connection = {};
  const opening = gate();
  const draining = gate();
  const drainStarted = gate();
  const close = t.mock.fn(async () => {
    drainStarted.release();
    await draining.waiting;
  });
  const firstPool = { close } as unknown as oracledb.Pool;
  const nextPool = {} as oracledb.Pool;
  let first = true;
  const createPool = t.mock.method(oracledb, "createPool", async () => {
    if (!first) return nextPool;
    first = false;
    await opening.waiting;
    return firstPool;
  });

  const acquiring = getOraPool(connection, poolOptions);
  const disconnecting = closeOraPool(connection);
  const otherDisconnect = closeOraPool(connection);
  const whileClosing = getOraPool(connection, poolOptions);
  const acquisitionResults = Promise.allSettled([acquiring, whileClosing]);
  opening.release();
  // Allow the assertions to fail deterministically if disconnect overlooked the pending pool.
  await Promise.race([drainStarted.waiting, disconnecting]);
  draining.release();

  assert.deepEqual(await Promise.all([disconnecting, otherDisconnect]), [true, true]);
  assert.deepEqual((await acquisitionResults).map(result => result.status), ["rejected", "rejected"]);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(await getOraPool(connection, poolOptions), nextPool);
  assert.equal(createPool.mock.callCount(), 2);
});

test("the connection test closes its session when the probe query fails", async t => {
  const failure = new Error("probe failed");
  const execute = t.mock.fn(async () => { throw failure; });
  const close = t.mock.fn(async () => {});
  t.mock.method(oracledb, "getConnection", async () => ({ execute, close }) as unknown as oracledb.Connection);

  await assert.rejects(testOracleConnection({}, "default"), error => error === failure);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test("the connection test attempts cleanup after session setup fails and preserves the setup error", async t => {
  const failure = new Error("could not set session module");
  const close = t.mock.fn(async () => { throw new Error("close failed"); });
  const execute = t.mock.fn();
  const conn = { set module(_name: string) { throw failure; }, execute, close };
  t.mock.method(oracledb, "getConnection", async () => conn as unknown as oracledb.Connection);

  await assert.rejects(testOracleConnection({}, "default"), error => error === failure);
  assert.equal(execute.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
});

test("the connection test reports a close error after a successful probe", async t => {
  const failure = new Error("close failed");
  const conn = {
    module: "",
    oracleServerVersionString: "23.0.0.0.0",
    execute: t.mock.fn(async (_sql: string) => ({})),
    close: t.mock.fn(async () => { throw failure; }),
  };
  t.mock.method(oracledb, "getConnection", async () => conn as unknown as oracledb.Connection);

  await assert.rejects(testOracleConnection({}, "SYSDBA"), error => error === failure);
  assert.equal(conn.module, "SQL Developer");
  assert.deepEqual(conn.execute.mock.calls[0].arguments, ["SELECT 1 FROM dual"]);
  assert.equal(conn.close.mock.callCount(), 1);
});
