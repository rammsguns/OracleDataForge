import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { normalizeStrataUrl, readAiConfig, strataHeaders } from './ai/config.ts';
import { AiSettingsStore, parseSettingsChange } from './ai/settings.ts';
import { registerAiRoutes, type AiRouteOptions } from './ai/routes.ts';
import { StrataClient } from './ai/strata.ts';

const defaults = readAiConfig({});
function temporary(t: TestContext) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const folder = fs.mkdtempSync(path.join(tempRoot, 'dataforge-ai-settings-'));
  t.after(() => { const resolved = fs.realpathSync(folder); assert.equal(path.dirname(resolved).toLowerCase(), tempRoot.toLowerCase()); fs.rmSync(resolved, { recursive: true, force: true }); });
  return path.join(folder, 'ai-settings.json');
}
const update = (store: AiSettingsStore, fields: Record<string, unknown> = {}) => parseSettingsChange({ baseUrl: defaults.baseUrl, model: '', apiKeyAction: 'keep', revision: store.snapshot().revision, ...fields });
async function fixture(t: TestContext, store: AiSettingsStore, transport: typeof fetch, extra: Partial<AiRouteOptions> = {}) {
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { res.locals.role = req.headers['x-test-role'] ?? 'Administrator'; next(); });
  registerAiRoutes(app, { config: defaults, settings: store, createClient: config => new StrataClient(config, transport), resolveTarget: () => null, ...extra });
  const listener = app.listen(0, '127.0.0.1'); await once(listener, 'listening');
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  return async (resource: string, method = 'GET', body?: unknown, role = 'Administrator', raw = false) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/ai/${resource}`, { method, headers: { 'Content-Type': 'application/json', 'x-test-role': role }, ...(body ? { body: raw ? String(body) : JSON.stringify(body) } : {}) });
    return { status: response.status, body: response.headers.get('content-type')?.includes('text/event-stream') ? await response.text() : await response.json() };
  };
}

test('editable Strata URLs allow literal local/LAN addresses and refuse cloud, metadata and redirects in URL fields', () => {
  for (const url of ['http://localhost:9090/v1/', 'http://10.20.1.3:8080/v1', 'https://172.16.1.20/v1', 'http://192.168.10.5:8000/v1', 'http://[::1]:8080/v1', 'http://[fd12::1]:8080/v1']) assert.ok(normalizeStrataUrl(url));
  for (const url of ['https://api.openai.com/v1', 'http://8.8.8.8/v1', 'http://169.254.169.254/v1', 'http://0.0.0.0:8080/v1', 'http://strata.example.com/v1', 'http://[::ffff:8.8.8.8]/v1', 'http://127.0.0.1/v1?url=http://cloud', 'http://key@127.0.0.1/v1', 'http://127.0.0.1/admin', 'file:///v1']) assert.throws(() => normalizeStrataUrl(url));
});

test('API key settings are encrypted, survive restart and are redacted from snapshots', async t => {
  const filename = temporary(t), key = randomBytes(32);
  const store = new AiSettingsStore(filename, key, defaults);
  const before = store.current();
  const snapshot = store.save(update(store, { baseUrl: 'http://192.168.1.20:9000/v1', model: 'qwen-local', apiKeyAction: 'replace', apiKey: 'test-only-private-key' }));
  assert.equal(snapshot.apiKeyConfigured, true); assert.equal(snapshot.apiKeySource, 'saved');
  assert.ok(!JSON.stringify(snapshot).includes('test-only-private-key'));
  assert.ok(!fs.readFileSync(filename, 'utf8').includes('test-only-private-key'));
  const reloaded = new AiSettingsStore(filename, key, defaults);
  assert.equal(reloaded.current().baseUrl, 'http://192.168.1.20:9000/v1');
  assert.equal(reloaded.current().model, 'qwen-local');
  assert.deepEqual(await strataHeaders(reloaded.current()), { Authorization: 'Bearer test-only-private-key' });
  assert.equal(before.baseUrl, defaults.baseUrl); assert.equal(before.apiKey, undefined);
  assert.throws(() => new AiSettingsStore(filename, randomBytes(32), defaults), /Cannot read/);
});

test('retaining and clearing saved keys have explicit behavior, including environment credentials', async t => {
  const filename = temporary(t), key = randomBytes(32);
  const store = new AiSettingsStore(filename, key, { ...defaults, apiKeyFile: 'private-file-never-returned' });
  assert.equal(store.snapshot().apiKeySource, 'environment');
  store.save(update(store, { apiKeyAction: 'replace', apiKey: 'first-key' }));
  store.save(update(store, { model: 'other-model' }));
  assert.equal(store.current().apiKey, 'first-key');
  store.save(update(store, { apiKeyAction: 'clear' }));
  assert.deepEqual(await strataHeaders(store.current()), {});
  assert.equal(store.snapshot().apiKeySource, 'none');
  assert.ok(!JSON.stringify(store.snapshot()).includes('private-file-never-returned'));
});

test('URL/model saves work without encryption, but API keys are never written in plaintext', t => {
  const filename = temporary(t), store = new AiSettingsStore(filename, null, defaults);
  store.save(update(store, { model: 'local' }));
  const old = fs.readFileSync(filename, 'utf8');
  assert.throws(() => store.save(update(store, { apiKeyAction: 'replace', apiKey: 'secret' })), /ENCRYPTION_KEY/);
  assert.equal(fs.readFileSync(filename, 'utf8'), old); assert.equal(store.current().apiKey, undefined);
  assert.equal(new AiSettingsStore(filename, null, defaults).current().model, 'local');
});

test('stale saves and invalid fields do not alter settings; failed writes retain the active configuration', t => {
  const filename = temporary(t), store = new AiSettingsStore(filename, randomBytes(32), defaults);
  const stale = update(store); store.save(update(store, { model: 'latest' }));
  assert.throws(() => store.save(stale), /another session/); assert.equal(store.current().model, 'latest');
  for (const fields of [{ apiKeyAction: 'replace', apiKey: 'bad\nkey' }, { apiKeyAction: 'keep', apiKey: 'secret' }, { role: 'Administrator' }, { baseUrl: 'https://cloud.example/v1' }]) assert.throws(() => update(store, fields));
  fs.unlinkSync(filename); fs.mkdirSync(filename);
  assert.throws(() => store.save(update(store, { model: 'failed' })), /previous settings are still active/);
  assert.equal(store.current().model, 'latest');
});

test('settings and model discovery enforce Administrator authorization before network access', async t => {
  let calls = 0;
  const store = new AiSettingsStore(temporary(t), randomBytes(32), defaults);
  const request = await fixture(t, store, async () => { calls++; throw new Error('must not call'); });
  for (const role of ['Developer', 'Viewer', 'Analyst']) {
    assert.equal((await request('settings', 'GET', undefined, role)).status, 403);
    assert.equal((await request('settings', 'PUT', update(store), role)).status, 403);
    assert.equal((await request('settings/models', 'POST', update(store), role)).status, 403);
  }
  assert.equal((await request('settings/models', 'POST', { ...update(store), baseUrl: 'https://cloud.example/v1' })).status, 400);
  const malformed = await request('settings', 'PUT', '{"apiKey":"private-test-key",oops', 'Administrator', true);
  assert.equal(malformed.status, 400); assert.deepEqual(malformed.body, { error: 'Invalid AI settings request.' });
  assert.equal(calls, 0);
});

test('model discovery uses unsaved URL/key without persisting; save updates capabilities and inference immediately', async t => {
  const filename = temporary(t), store = new AiSettingsStore(filename, randomBytes(32), defaults);
  const observed: { url: string; authorization: string | null; model?: string }[] = [];
  const request = await fixture(t, store, async (url, init) => {
    const address = String(url), authorization = new Headers(init?.headers).get('authorization');
    observed.push({ url: address, authorization, model: init?.body ? JSON.parse(String(init.body)).model : undefined });
    assert.equal(init?.redirect, 'error');
    if (address.endsWith('/health')) return Response.json({ status: 'ok', loaded: true });
    if (address.endsWith('/models')) return Response.json({ data: [{ id: 'qwen-local' }, { id: 'coder-local' }] });
    return new Response('data: {"choices":[{"delta":{"content":"Ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const candidate = update(store, { baseUrl: 'http://10.0.0.20:9000/v1', model: 'coder-local', apiKeyAction: 'replace', apiKey: 'private-test-key' });
  const discovery = await request('settings/models', 'POST', candidate);
  assert.equal(discovery.status, 200); assert.deepEqual(discovery.body.models, ['qwen-local', 'coder-local']);
  assert.equal(fs.existsSync(filename), false); assert.equal(store.current().baseUrl, defaults.baseUrl);
  assert.ok(observed.every(item => item.url.startsWith('http://10.0.0.20:9000/') && item.authorization === 'Bearer private-test-key'));
  const save = await request('settings', 'PUT', candidate);
  assert.equal(save.status, 200); assert.ok(!JSON.stringify(save.body).includes('private-test-key'));
  const capabilities = await request('capabilities'); assert.equal(capabilities.body.model, 'coder-local'); assert.equal(capabilities.body.ready, true);
  const chat = await request('chat', 'POST', { question: 'Explain Oracle packages' });
  assert.equal(chat.status, 200); assert.match(chat.body, /"outcome":"complete"/);
  assert.equal(observed.at(-1)?.model, 'coder-local');
  const redacted = await request('settings'); assert.equal(redacted.body.apiKeyConfigured, true); assert.ok(!JSON.stringify(redacted.body).includes('private-test-key'));
});

test('persisted AI settings override invalid environment defaults and remain usable', async t => {
  const filename = temporary(t), key = randomBytes(32), store = new AiSettingsStore(filename, key, defaults);
  store.save(update(store, { baseUrl: 'http://10.0.0.20:9000/v1', model: 'saved-model' }));
  const request = await fixture(t, store, async url => {
    assert.ok(String(url).startsWith('http://10.0.0.20:9000/'));
    return Response.json(String(url).endsWith('/health') ? { status: 'ok' } : { data: [{ id: 'saved-model' }] });
  }, { config: undefined, settings: undefined, settingsFile: filename, encryptionKey: key, env: { DATAFORGE_STRATA_URL: 'not a URL', DATAFORGE_AI_TIMEOUT_MS: 'invalid' } });
  assert.equal((await request('settings')).status, 200);
  const capabilities = await request('capabilities'); assert.equal(capabilities.body.ready, true); assert.equal(capabilities.body.model, 'saved-model');
});

test('administrators can recover invalid environment defaults in Settings without enabling an unsaved fallback', async t => {
  const filename = temporary(t), key = randomBytes(32), store = new AiSettingsStore(filename, key, defaults);
  let calls = 0;
  const request = await fixture(t, store, async url => { calls++; return Response.json(String(url).endsWith('/health') ? { status: 'ok' } : { data: [{ id: 'local-model' }] }); }, {
    config: undefined, settings: undefined, settingsFile: filename, encryptionKey: key, env: { DATAFORGE_STRATA_URL: 'https://cloud.example/v1' },
  });
  assert.equal((await request('capabilities')).body.enabled, false); assert.equal(calls, 0);
  const snapshot = (await request('settings')).body;
  assert.equal((await request('settings', 'PUT', { baseUrl: snapshot.baseUrl, model: 'local-model', revision: snapshot.revision, apiKeyAction: 'keep' })).status, 200);
  assert.equal((await request('capabilities')).body.ready, true);
});
