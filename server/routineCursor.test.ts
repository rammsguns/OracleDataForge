import assert from "node:assert/strict";
import test from "node:test";
import { ROUTINE_CURSOR_DEFAULT_ROWS, ROUTINE_CURSOR_MAX_ROWS } from "../src/utils/routineCursorLimits.ts";
import { readRoutineCursor, type RoutineCursor } from "./routineCursor.ts";

function fixture(totalRows: number) {
  let offset = 0;
  const requests: number[] = [];
  const results: RoutineCursor[] = [];
  let closes = 0;
  const cursor = {
    metaData: [{ name: "ID" }],
    async getRows(count: number) {
      // The first driver response may consist of only the two prefetched rows.
      const size = Math.min(count, requests.length === 0 ? 2 : count, totalRows - offset);
      requests.push(count);
      return Array.from({ length: size }, () => [++offset]);
    },
    async close() { closes++; },
  };
  return {
    requests, results,
    get closes() { return closes; },
    run: (limit: number) => readRoutineCursor("RETURN", cursor, limit, results, Number),
  };
}

test("keeps fetching beyond the two prefetched cursor rows", async () => {
  const cursor = fixture(3);
  await cursor.run(ROUTINE_CURSOR_DEFAULT_ROWS);
  assert.deepEqual(cursor.results, [{ name: "RETURN", columns: ["ID"], rows: [[1], [2], [3]], truncated: false }]);
  assert.equal(cursor.closes, 1);
});

test("reports truncation at the default limit only when there is an extra row", async () => {
  for (const extra of [0, 1]) {
    const cursor = fixture(ROUTINE_CURSOR_DEFAULT_ROWS + extra);
    await cursor.run(ROUTINE_CURSOR_DEFAULT_ROWS);
    assert.equal(cursor.results[0].rows.length, ROUTINE_CURSOR_DEFAULT_ROWS);
    assert.equal(cursor.results[0].truncated, extra > 0);
    assert.equal(cursor.requests.at(-1), extra ? 999 : 1);
    assert.equal(cursor.closes, 1);
  }
});

test("fetches up to the configured maximum in bounded batches", async () => {
  const cursor = fixture(ROUTINE_CURSOR_MAX_ROWS + 10);
  await cursor.run(ROUTINE_CURSOR_MAX_ROWS);
  const [result] = cursor.results;
  assert.equal(result.rows.length, ROUTINE_CURSOR_MAX_ROWS);
  assert.deepEqual(result.rows.at(-1), [ROUTINE_CURSOR_MAX_ROWS]);
  assert.equal(result.truncated, true);
  assert.ok(cursor.requests.every(size => size <= 1_000));
  assert.equal(cursor.closes, 1);
});
