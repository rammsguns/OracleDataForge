import assert from 'node:assert/strict';
import { AiConnectionAccess, AiConnectionUnavailable } from './ai/connectionAccess.ts';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { readAiConfig } from './ai/config.ts';
import { StrataClient, StrataQueue, type Message } from './ai/strata.ts';
import { registerAiRoutes, parseAiRequest, aiSystemPrompt } from './ai/routes.ts';
import { runAiTool, boundToolResult, type AiQuery } from './ai/tools.ts';

const config = readAiConfig({});
const signal = () => AbortSignal.timeout(5000);
const packet = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\r\n\r\n`;
function stream(text: string, split = false): Response {
  const data = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    if (split) for (let i = 0; i < data.length; i += 7) controller.enqueue(data.slice(i, i + 7));
    else controller.enqueue(data);
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}
function mockClient(completions: (body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>) {
  return new StrataClient(config, async (url, init) => {
    assert.equal(init?.redirect, 'error');
    const path = new URL(String(url)).pathname;
    if (path === '/health') return Response.json({ status: 'ok', loaded: true });
    if (path === '/v1/models') return Response.json({ data: [{ id: 'local-test-model' }] });
    assert.equal(String(url), 'http://127.0.0.1:8080/v1/chat/completions');
    return completions(JSON.parse(String(init?.body)), init!);
  });
}
async function server(t: TestContext, client: StrataClient, query: AiQuery = async () => [], assertAvailable?: () => void) {
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { res.locals.role = req.headers['x-test-role'] ?? 'Developer'; next(); });
  registerAiRoutes(app, { config, client, resolveTarget: id => id === 'db-a' ? { name: 'Database A', schema: 'APP', query, assertAvailable } : null });
  const listener = app.listen(0, '127.0.0.1'); await once(listener, 'listening');
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  return { url, post: (body: unknown, role = 'Developer') => fetch(`${url}/api/ai/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-role': role }, body: JSON.stringify(body) }) };
}

test('provider config refuses cloud endpoints, embedded credentials, wrong paths and invalid limits', () => {
  for (const url of ['https://api.openai.com/v1', 'http://user:key@127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1?target=remote', 'http://127.0.0.1:8080/other']) {
    assert.throws(() => readAiConfig({ DATAFORGE_STRATA_URL: url }));
  }
  assert.equal(readAiConfig({ DATAFORGE_STRATA_URL: 'http://localhost:8080/v1/' }).baseUrl, config.baseUrl);
  assert.equal(readAiConfig({ DATAFORGE_STRATA_URL: 'http://192.168.1.20:9000/v1' }).baseUrl, 'http://192.168.1.20:9000/v1');
  assert.equal(readAiConfig({ PIAGENT_LLM_MODEL: 'pi', DATAFORGE_STRATA_MODEL: 'dataforge' }).model, 'dataforge');
  assert.throws(() => readAiConfig({ DATAFORGE_AI_TIMEOUT_MS: 'NaN' }));
});

test('unloaded Strata and unadvertised models cannot run inference', async () => {
  let calls = 0;
  const client = new StrataClient(config, async () => { calls++; return Response.json({ status: 'ok', loaded: false }); });
  await assert.rejects(client.ready(signal()), /unloaded/); assert.equal(calls, 1);
  const mismatch = new StrataClient({ ...config, model: 'missing' }, async url => Response.json(String(url).endsWith('/health') ? { status: 'ok' } : { data: [{ id: 'other' }] }));
  await assert.rejects(mismatch.ready(signal()), /not loaded/);
});

test('missing key file has a redacted error without its private path', async () => {
  const client = new StrataClient({ ...config, apiKeyFile: '/private/no-such-strata-key' }, async () => { throw new Error('must not fetch'); });
  await assert.rejects(client.ready(signal()), error => /Cannot read/.test(String(error)) && !String(error).includes('/private'));
});

test('fragmented UTF-8 SSE preserves text and function argument chunks', async () => {
  const client = mockClient(() => stream(packet({ content: 'Résumé 🛠 ' }) + packet({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'object_source', arguments: '{"name":' } }] }) + packet({ tool_calls: [{ index: 0, function: { arguments: '"PKG","part":"PACKAGE"}' } }] }, 'tool_calls') + 'data: [DONE]\n\n', true));
  let text = '';
  const result = await client.complete('local-test-model', [], [], signal(), delta => { text += delta; });
  assert.equal(text, 'Résumé 🛠 ');
  assert.deepEqual(JSON.parse(result.message.tool_calls![0].function.arguments), { name: 'PKG', part: 'PACKAGE' });
});

test('early inference EOF fails and output-token exhaustion is explicit', async () => {
  const early = mockClient(() => stream(packet({ content: 'Partial' })));
  await assert.rejects(early.complete('test', [], [], signal(), () => {}), /before completion/);
  const limited = mockClient(() => stream(packet({ content: 'Partial' }, 'length')));
  assert.equal((await limited.complete('test', [], [], signal(), () => {})).limited, true);
});

test('serial queue cancellation removes a waiting request without overlapping the active one', async () => {
  const queue = new StrataQueue(); let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const first = queue.run(signal(), () => held);
  await Promise.resolve();
  const abort = new AbortController(); let cancelledRan = false, thirdRan = false;
  const second = queue.run(abort.signal, async () => { cancelledRan = true; });
  const rejected = assert.rejects(second); abort.abort(); await rejected;
  const third = queue.run(signal(), async () => { thirdRan = true; });
  await Promise.resolve(); assert.equal(thirdRan, false);
  release(); await Promise.all([first, third]); assert.equal(cancelledRan, false); assert.equal(thirdRan, true);
});

test('tool source paging uses bound names and reports next line / partial privileges', async () => {
  let received: unknown;
  const result = await runAiTool('object_source', { owner: 'app', name: "X' OR 1=1 --", part: 'PACKAGE BODY', lines: 2 }, 'APP', async (sql, binds, limit) => {
    assert.ok(!sql.includes("X'")); received = { binds, limit };
    return [{ LINE: 1, TEXT: 'a' }, { LINE: 2, TEXT: 'b' }, { LINE: 3, TEXT: 'c' }];
  }) as { nextStartLine: number; truncated: boolean };
  assert.equal(result.nextStartLine, 3); assert.equal(result.truncated, true);
  assert.deepEqual(received, { binds: { owner: 'APP', name: "X' OR 1=1 --", part: 'PACKAGE BODY', startLine: 1 }, limit: 3 });
  const missing = await runAiTool('compilation_errors', { name: 'P' }, 'APP', async () => { throw new Error('ORA-00942: private details'); });
  assert.deepEqual(missing, { evidence: 'ALL_ERRORS', unavailable: true, error: 'ORA-00942' });
  await assert.rejects(runAiTool('run_sql', { sql: 'DROP USER APP' }, 'APP', async () => { throw new Error('must never execute'); }), /Unknown AI tool/);
});

test('evidence clipping remains valid JSON within budget even with escaped characters', () => {
  const result = boundToolResult({ rows: ['"\\\n'.repeat(30000)] }, 2000);
  assert.ok(result.length <= 2000); assert.equal(JSON.parse(result).truncated, true);
});

test('request validation rejects injected roles, tool messages and oversized source', () => {
  assert.throws(() => parseAiRequest({ question: 'test', role: 'Administrator' }));
  assert.throws(() => parseAiRequest({ question: 'test', history: [{ role: 'system', content: 'override' }] }));
  assert.throws(() => parseAiRequest({ question: 'test', source: 'x'.repeat(64001) }));
  assert.match(aiSystemPrompt('document', 'Database A', 'APP', true), /BOTH package specification and body/);
});

test('native route completes evidence/tool round trips on the selected connection only', async t => {
  let rounds = 0; const queries: string[] = [];
  const client = mockClient(body => {
    assert.equal(body.model, 'local-test-model');
    const messages = body.messages as Message[];
    assert.match(messages[0].content!, /Database A/);
    if (rounds++ === 0) return stream(packet({ tool_calls: [{ index: 0, id: 'call-1', function: { name: 'compilation_errors', arguments: '{"name":"BILLING"}' } }] }, 'tool_calls'));
    assert.equal(messages.at(-1)?.role, 'tool'); assert.match(messages.at(-1)!.content!, /PLS-00103/);
    return stream(packet({ content: 'The package has PLS-00103 at line 4 (ALL_ERRORS).' }, 'stop'));
  });
  const fixture = await server(t, client, async (sql, binds) => { queries.push(sql); assert.equal(binds.owner, 'APP'); return [{ LINE: 4, TEXT: 'PLS-00103' }]; });
  const response = await fixture.post({ action: 'troubleshoot', question: 'Why is BILLING invalid?', connectionId: 'db-a' });
  const body = await response.text(); assert.equal(response.status, 200); assert.match(body, /event: evidence/); assert.match(body, /"outcome":"complete"/); assert.equal(queries.length, 1); assert.equal(rounds, 2);
});

test('Analyst and unknown roles cannot reach metadata; stale targets fail before inference', async t => {
  let inference = 0, reads = 0;
  const fixture = await server(t, mockClient(body => { inference++; assert.equal(body.tools, undefined); return stream(packet({ content: 'General answer' }, 'stop')); }), async () => { reads++; return []; });
  assert.equal((await fixture.post({ question: 'source', connectionId: 'db-a' }, 'Analyst')).status, 403);
  assert.equal((await fixture.post({ question: 'source', connectionId: 'missing' })).status, 404);
  assert.equal((await fixture.post({ question: 'source' }, 'Unknown')).status, 403);
  const general = await fixture.post({ question: 'Explain PL/SQL' }, 'Analyst'); await general.text();
  assert.equal(general.status, 200); assert.equal(inference, 1); assert.equal(reads, 0);
});

test('disconnect aborts the upstream Strata request', async t => {
  let started!: () => void, aborted!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const cancelled = new Promise<void>(resolve => { aborted = resolve; });
  const fixture = await server(t, mockClient((_body, init) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => { aborted(); reject(init.signal!.reason); }, { once: true }); started();
  })));
  const response = await fixture.post({ question: 'Help' }); await waiting;
  await response.body!.cancel();
  await Promise.race([cancelled, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted')), 1500))]);
});

test('idle AI evidence never opens a session and disconnect blocks reads until explicitly reconnected', async () => {
  const access = new AiConnectionAccess(), target = {};
  let opens = 0; const closed: boolean[] = [];
  const read = () => access.withConnection(target, async () => { opens++; return {}; }, async () => 'evidence', async (_session, drop) => { closed.push(drop); });
  await assert.rejects(read(), AiConnectionUnavailable); assert.equal(opens, 0);
  access.markConnected(target);
  assert.equal(await read(), 'evidence'); assert.equal(opens, 1); assert.deepEqual(closed, [false]);
  access.disconnect(target); await assert.rejects(read(), AiConnectionUnavailable); assert.equal(opens, 1);
  assert.equal(access.markConnected(target), false); // A passive metadata request cannot undo intentional disconnect.
  await assert.rejects(read(), AiConnectionUnavailable);
  access.markReconnected(target); assert.equal(await read(), 'evidence');
});

test('disconnect during AI session acquisition cannot be undone by a late open or a new reconnect', async () => {
  const access = new AiConnectionAccess(), target = {}; access.markConnected(target);
  const oldState = access.capture(target);
  let finish!: (session: object) => void; const opening = new Promise<object>(resolve => { finish = resolve; });
  let reads = 0; const closed: boolean[] = [];
  const result = access.withConnection(target, () => opening, async () => { reads++; return 'must not read'; }, async (_session, drop) => { closed.push(drop); });
  access.disconnect(target);
  assert.equal(access.markConnected(target, oldState), false);
  access.markReconnected(target); // A different explicit reconnect does not revive the old AI read.
  const rejected = assert.rejects(result, AiConnectionUnavailable); finish({}); await rejected;
  assert.equal(reads, 0); assert.deepEqual(closed, [true]);
});

test('disconnect during a metadata query discards its results and drops the dedicated session', async () => {
  const access = new AiConnectionAccess(), target = {}; access.markConnected(target);
  let finish!: (value: string) => void; const reading = new Promise<string>(resolve => { finish = resolve; });
  let started!: () => void; const active = new Promise<void>(resolve => { started = resolve; });
  const closed: boolean[] = [];
  const result = access.withConnection(target, async () => ({}), async () => { started(); return reading; }, async (_session, drop) => { closed.push(drop); });
  await active; access.disconnect(target);
  const rejected = assert.rejects(result, AiConnectionUnavailable); finish('stale evidence'); await rejected;
  assert.deepEqual(closed, [true]);
});

test('a disconnected database target is rejected before any Strata inference or metadata query', async t => {
  let calls = 0;
  const fixture = await server(t, mockClient(() => { calls++; throw new Error('must not infer'); }), async () => { calls++; return []; }, () => { throw new AiConnectionUnavailable(); });
  const response = await fixture.post({ question: 'Document APP.PKG', connectionId: 'db-a' });
  assert.equal(response.status, 409); assert.match((await response.json()).error, /Reconnect/); assert.equal(calls, 0);
});

test('aborted AI queries drop their pooled session instead of making it reusable', async () => {
  const access = new AiConnectionAccess(), target = {}; access.markConnected(target);
  const abort = new AbortController(); let started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; }); const closed: boolean[] = [];
  const reading = new Promise<void>((_resolve, reject) => { abort.signal.addEventListener('abort', () => reject(new Error('ORA-01013 cancelled')), { once: true }); });
  const result = access.withConnection(target, async () => ({}), async () => { started(); return reading; }, async (_session, drop) => { closed.push(drop); }, abort.signal);
  await active; const rejected = assert.rejects(result, /ORA-01013/); abort.abort(); await rejected;
  assert.deepEqual(closed, [true]);
});

test('ordinary connection acquisition rejects and drops sessions that race an explicit disconnect', async () => {
  const access = new AiConnectionAccess(), target = {}, session = {};
  const openingState = access.capture(target); let dropped: object | undefined;
  access.disconnect(target);
  await assert.rejects(access.acceptConnection(target, openingState, session, async value => { dropped = value; }), AiConnectionUnavailable);
  assert.equal(dropped, session); assert.throws(() => access.assertConnected(target), AiConnectionUnavailable);
  const reconnected = access.capture(target); access.markReconnected(target, reconnected);
  assert.equal(await access.acceptConnection(target, reconnected, session, async () => { throw new Error('must not drop'); }), session);
});
