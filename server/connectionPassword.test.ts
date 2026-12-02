import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import express from "express";
import { AuthConcurrency } from "./authConcurrency.ts";
import { registerConnectionPasswordRoute } from "./connectionPassword.ts";
import type { StoredUser } from "./userStore.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, verifyPassword = async () => true) {
  const admin: StoredUser = { id: "admin", name: "Admin", email: "admin@example.com", role: "Administrator",
    status: "Active", mfa: false, salt: "salt", hash: "hash", createdAt: "2026-12-01" };
  const users = new Map([[admin.email, admin]]);
  const authConcurrency = new AuthConcurrency();
  const failures: string[] = [];
  let cooldown = 0;
  let calls = 0;
  const app = express();
  app.use(express.json());
  registerConnectionPasswordRoute(app, {
    getConnection: id => id === "saved" ? { password: "test-only-oracle-password" } : undefined,
    users, authToken: "test-only-token", dummyCredential: { salt: "dummy", hash: "dummy" },
    verifyPassword: async () => { calls++; return verifyPassword(); }, authConcurrency,
    authCooldownRemaining: () => cooldown, recordAuthFailure: (_address, username) => { failures.push(username); },
  });
  const listener = app.listen(0, "0.0.0.0");
  await once(listener, "listening");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const reveal = async (username = admin.email, password = "test-only-password", id = "saved") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/connections/${id}/password/reveal`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }),
    });
    return { status: response.status, body: await response.json(), retry: response.headers.get("Retry-After") };
  };
  return { admin, users, authConcurrency, failures, reveal, calls: () => calls, cooldown: (value: number) => { cooldown = value; } };
}

test("password reveal shares the login concurrency ceiling and releases capacity", async t => {
  const f = await fixture(t);
  const finish = deferred<boolean>();
  const held = Array.from({ length: 4 }, () => f.authConcurrency.run("127.0.0.1", () => finish.promise));
  try {
    const response = await f.reveal();
    assert.equal(response.status, 429);
    assert.equal(response.retry, "1");
    assert.equal(f.calls(), 0);
    assert.equal(response.body.password, undefined);
  } finally { finish.resolve(true); await Promise.all(held); }
  assert.equal((await f.reveal()).status, 200);
});

for (const change of ["suspend", "demote", "delete", "password", "replace"] as const) {
  test(`password reveal rejects an Administrator ${change} during verification`, async t => {
    const started = deferred<void>(), finish = deferred<boolean>();
    const f = await fixture(t, () => { started.resolve(); return finish.promise; });
    const response = f.reveal();
    await started.promise;
    if (change === "suspend") f.admin.status = "Suspended";
    if (change === "demote") f.admin.role = "Viewer";
    if (change === "delete") f.users.delete(f.admin.email);
    if (change === "password") { f.admin.salt = "new-salt"; f.admin.hash = "new-hash"; }
    if (change === "replace") f.users.set(f.admin.email, { ...f.admin, id: "new-account" });
    finish.resolve(true);
    const result = await response;
    assert.equal(result.status, 403);
    assert.equal(result.body.password, undefined);
  });
}

test("active Administrators and the break-glass token can reveal, with failures and cooldown preserved", async t => {
  const f = await fixture(t);
  assert.equal((await f.reveal()).body.password, "test-only-oracle-password");
  assert.equal((await f.reveal("dataforge", "test-only-token")).status, 200);
  assert.equal((await f.reveal("dataforge", "wrong-token")).status, 403);
  f.admin.role = "Viewer";
  assert.equal((await f.reveal()).status, 403);
  assert.equal((await f.reveal("unknown@example.com")).status, 403);
  assert.equal(f.failures.length, 3);
  f.cooldown(1500);
  const blocked = await f.reveal();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retry, "2");
  assert.equal((await f.reveal(undefined, undefined, "missing")).status, 404);
});


test("password reveal respects the global ceiling across client addresses", async t => {
  const f = await fixture(t);
  const finish = deferred<boolean>();
  const held = Array.from({ length: 8 }, (_, i) => f.authConcurrency.run(`other-client-${i}`, () => finish.promise));
  try {
    assert.equal((await f.reveal()).status, 429);
    assert.equal(f.calls(), 0);
  } finally { finish.resolve(true); await Promise.all(held); }
  assert.equal((await f.reveal()).status, 200);
});

test("a wrong Administrator password cannot reveal a secret and releases verification capacity", async t => {
  const f = await fixture(t, async () => false);
  for (let i = 0; i < 6; i++) {
    const response = await f.reveal();
    assert.equal(response.status, 403);
    assert.equal(response.body.password, undefined);
  }
  assert.equal(f.calls(), 6);
  assert.equal(f.failures.length, 6);
});
