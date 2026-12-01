import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
const browser = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage'] as const) {
  Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const { createRoot } = await import('react-dom/client');
const { StudioSnapshot, useStudio } = await import('../state/store');
const { default: AiAssistant } = await import('./AiAssistant');
const { default: AiMarkdown } = await import('./AiMarkdown');
const { aiConversations, aiPromptHistoryKey, loadAiPrompts, rememberAiPrompt } = await import('../utils/aiPromptHistory');
after(async () => { await browser.happyDOM.close(); });
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const caps = { enabled: true, ready: true, model: 'local-model', databaseTools: true, detail: 'ready' };

function setup(t: TestContext) {
  localStorage.clear();
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement); const opened: string[] = []; const openedTargets: (string | undefined)[] = [];
  const studio = (connection = 'db-a', role = 'Developer', status = 'connected', hostName = 'original-host') => ({
    activeConnId: connection, accessRole: role, session: null, toast: () => {}, setActiveConnId: () => {},
    connections: [{ id: connection, name: `Database ${connection}`, user: 'APP', host: hostName, status }], openSqlWorksheet: (code: string, _title: string, targetId?: string) => { opened.push(code); openedTargets.push(targetId); },
  }) as unknown as ReturnType<typeof useStudio>;
  const render = (connection = 'db-a', role = 'Developer', status = 'connected', hostName = 'original-host') => act(async () => root.render(<StudioSnapshot value={studio(connection, role, status, hostName)}><AiAssistant source="PACKAGE demo AS END;" objectName="APP.DEMO" initialAction="document" /></StudioSnapshot>));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label || item.getAttribute('aria-label') === label);
    assert.ok(button, `Missing button: ${label}`); await act(async () => button.click());
  };
  const input = async (label: string, value: string) => act(async () => {
    const field = host.querySelector(`[aria-label="${label}"]`)!;
    const prototype = field.tagName === 'TEXTAREA' ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new browser.Event('input', { bubbles: true }));
  });
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  return { host, root, studio, render, click, input, opened, openedTargets };
}

test('AI document workflow attaches source, displays evidence and opens proposed code without execution', async t => {
  const requests: { url: string; body?: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('capabilities')) return Response.json(caps);
    assert.equal(url, '/api/ai/chat');
    return new Response(event('start', { model: 'local-model' }) + event('delta', { text: '# Demo package\n\n```sql\nSELECT 1 FROM dual;\n```' }) + event('evidence', { name: 'object_source', content: '{"rows":[]}' }) + event('done', { outcome: 'complete' }));
  });
  const { host, render, click, opened } = setup(t); await render(); await click('Ask');
  const sent = requests.find(item => item.body)?.body;
  assert.equal(sent?.connectionId, 'db-a'); assert.equal(sent?.action, 'document'); assert.equal(sent?.source, 'PACKAGE demo AS END;');
  assert.match(host.textContent!, /Demo package/); assert.match(host.textContent!, /Database evidence · 1 reads/);
  assert.ok([...host.querySelectorAll('button')].some(button => button.textContent === 'Save .md'));
  assert.deepEqual(opened, []); await click('Open in worksheet'); assert.deepEqual(opened, ['SELECT 1 FROM dual;']);
  assert.equal(requests.filter(item => !['/api/ai/capabilities', '/api/ai/chat'].includes(item.url)).length, 0);
});

test('changing target aborts inference and clears the previous database answer', async t => {
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    requestSignal = init?.signal ?? undefined;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(event('delta', { text: 'Old database answer' })));
      requestSignal!.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
    } }));
  });
  const { host, render, click } = setup(t); await render();
  // The request keeps streaming; do not await the async click handler's whole network turn.
  const button = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Ask')!;
  await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.match(host.textContent!, /Old database answer/);
  await render('db-b'); assert.equal(requestSignal?.aborted, true); assert.doesNotMatch(host.textContent!, /Old database answer/);
  assert.ok([...host.querySelectorAll('button')].some(item => item.textContent === 'Ask'));
  void click;
});

test('Analyst questions omit database targets and have no worksheet action', async t => {
  let sent: Record<string, unknown> | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json({ ...caps, databaseTools: false });
    sent = JSON.parse(String(init?.body));
    return new Response(event('delta', { text: '```sql\nSELECT 1 FROM dual;\n```' }) + event('done', { outcome: 'complete' }));
  });
  const { host, render, click } = setup(t); await render('db-a', 'Analyst'); await click('Ask');
  assert.equal(sent?.connectionId, ''); assert.equal(host.querySelector('[aria-label="AI connection"]'), null);
  assert.ok(![...host.querySelectorAll('button')].some(item => item.textContent === 'Open in worksheet'));
});

test('generated Markdown renders hostile HTML as inert text', async t => {
  const { root, host } = setup(t);
  await act(async () => root.render(<AiMarkdown text={'<script>window.secret=1</script>\n<img src=x onerror=alert(1)>\n\n```sql\nDROP TABLE demo;\n```'} />));
  assert.equal(host.querySelector('script'), null); assert.equal(host.querySelector('img'), null);
  assert.match(host.textContent!, /<script>/);
});

test('Strata details show generation speed, exact context usage and totals across tool rounds', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('capabilities')) return Response.json({ ...caps, contextWindowTokens: 32768, limits: { maxOutputTokens: 8000, contextBudgetChars: 96000, timeoutMs: 600000 } });
    return new Response(event('delta', { text: 'Answer' }) + event('metrics', {
      model: 'local-model', contextWindowTokens: 32768, contextBudgetChars: 96000, maxOutputTokens: 8000, elapsedMs: 4321, toolCalls: 1, prunedHistoryMessages: 2,
      rounds: [
        { round: 1, contextChars: 12000, queueMs: 100, elapsedMs: 1000, complete: true, promptTokens: 2000, outputTokens: 100, cachedTokens: 0 },
        { round: 2, contextChars: 16000, queueMs: 200, elapsedMs: 3000, complete: true, promptTokens: 4000, outputTokens: 200, cachedTokens: 2000, firstTokenMs: 500, tokensPerSecond: 80, speedSource: 'server' },
      ],
    }) + event('done', { outcome: 'complete' }));
  });
  const { host, render, click } = setup(t); await render(); await click('Ask');
  const details = host.querySelector('[aria-label="Strata statistics"]')!;
  assert.ok(details); assert.match(details.textContent!, /80\.0 tokens\/s/); assert.match(details.textContent!, /4\.32 s elapsed/);
  assert.match(details.textContent!, /6,000 prompt \/ 300 output \/ 2,000 cached/);
  assert.match(details.textContent!, /2\/2 rounds report prompt/); assert.match(details.textContent!, /0\.50 s/);
  assert.equal(details.querySelector('[aria-label="Model context usage"]')?.getAttribute('value'), '4200');
  assert.equal(details.querySelector('[aria-label="Model context usage"]')?.getAttribute('max'), '32768');
  assert.equal(details.querySelector('[aria-label="Request character budget usage"]')?.getAttribute('value'), '16000');
  assert.match(host.textContent!, /Context: 32,768 tokens/);
});

test('Strata details label unavailable token data and retain partial statistics after cancellation', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(event('metrics', { contextWindowTokens: 32768, contextBudgetChars: 96000, maxOutputTokens: 8000, elapsedMs: 1000, toolCalls: 0, prunedHistoryMessages: 0,
        rounds: [{ round: 1, contextChars: 3000, promptTokens: 1000, complete: false }] })));
      init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
    } }));
  });
  const { host, render, click } = setup(t); await render();
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Ask')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  await click('Stop');
  const details = host.querySelector('[aria-label="Strata statistics"]')!;
  assert.match(details.textContent!, /Speed not reported/); assert.match(details.textContent!, /0\/1 report output/);
  assert.match(details.textContent!, /1 · interrupted/);
  assert.doesNotMatch(details.textContent!, /0\.00 s/);
  assert.equal(details.querySelector('[aria-label="Model context usage"]'), null);
  assert.match(host.textContent!, /cancelled/);
});

test('Administrator settings edit URL/key, load models and apply a selected model without a restart', async t => {
  const settings = { baseUrl: 'http://127.0.0.1:8080/v1', model: '', revision: 'revision-1', apiKeyConfigured: true, apiKeySource: 'saved', canStoreApiKey: true };
  const writes: { url: string; method?: string; body: Record<string, unknown> }[] = [];
  let statuses = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) { statuses++; return Response.json({ ...caps, ready: false }); }
    if (!init?.method) return Response.json(settings);
    const body = JSON.parse(String(init.body)); writes.push({ url, method: init.method, body });
    if (url.endsWith('/models')) return Response.json({ models: ['qwen-local', 'coder-local'], detail: 'Connected to Strata.' });
    return Response.json({ ...settings, baseUrl: body.baseUrl, model: body.model, revision: 'revision-2' });
  });
  const { host, render, click } = setup(t); await render('db-a', 'Administrator'); await click('Settings');
  const input = async (label: string, value: string) => act(async () => {
    const field = host.querySelector(`[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new browser.Event('input', { bubbles: true }));
  });
  const select = async (label: string, value: string) => act(async () => {
    const field = host.querySelector(`[aria-label="${label}"]`)! as unknown as HTMLSelectElement;
    field.value = value; field.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
  });
  assert.ok(host.querySelector('[role="dialog"][aria-label="AI Settings"]'));
  assert.equal(host.querySelector('[aria-label="Strata API key"]'), null);
  await input('Strata API URL', 'http://192.168.1.20:9000/v1');
  await select('API key action', 'replace');
  assert.equal(host.querySelector('[aria-label="Strata API key"]')?.getAttribute('type'), 'password');
  await input('Strata API key', 'test-only-ui-key');
  await click('Test / Load models');
  assert.equal(writes.length, 1); assert.equal(writes[0].url, '/api/ai/settings/models');
  assert.equal(writes[0].body.baseUrl, 'http://192.168.1.20:9000/v1'); assert.equal(writes[0].body.apiKey, 'test-only-ui-key');
  assert.ok(host.querySelector('[aria-label="Strata model"]')?.textContent?.includes('coder-local'));
  await select('Strata model', 'coder-local'); await click('Save settings');
  assert.equal(writes[1].method, 'PUT'); assert.equal(writes[1].body.model, 'coder-local');
  assert.equal(writes[1].body.revision, 'revision-1'); assert.equal(writes[1].body.apiKeyAction, 'replace');
  assert.equal(host.querySelector('[role="dialog"]'), null); assert.equal(statuses, 2);
});

test('AI settings retain unsaved fields after an error and are hidden from non-administrators', async t => {
  const settings = { baseUrl: 'http://127.0.0.1:8080/v1', model: 'current-model', revision: 'revision-1', apiKeyConfigured: true, apiKeySource: 'environment', canStoreApiKey: true };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    if (init?.method === 'PUT') return Response.json({ error: 'AI settings changed in another session.' }, { status: 409 });
    return Response.json(settings);
  });
  const { host, render, click } = setup(t);
  for (const role of ['Developer', 'Viewer', 'Analyst']) { await render('db-a', role); assert.ok(!host.querySelector('[aria-label="AI Settings"]')); }
  await render('db-a', 'Administrator'); await click('Settings');
  await act(async () => {
    const field = host.querySelector('[aria-label="Strata API URL"]')!;
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'http://10.0.0.20:9000/v1');
    field.dispatchEvent(new browser.Event('input', { bubbles: true }));
  });
  await click('Save settings');
  assert.ok(host.querySelector('[role="dialog"]'));
  assert.equal((host.querySelector('[aria-label="Strata API URL"]') as unknown as HTMLInputElement).value, 'http://10.0.0.20:9000/v1');
  assert.match(host.textContent!, /another session/);
});

test('idle connections require an explicit reconnect before requesting AI evidence', async t => {
  let chatCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    chatCalls++; throw new Error('must not call chat for an idle connection');
  });
  const { host, render, click } = setup(t); await render('db-a', 'Developer', 'idle'); await click('Ask');
  assert.match(host.textContent!, /Reconnect the selected connection/); assert.equal(chatCalls, 0);
});

test('assistant history is cleared when a saved connection changes host under the same ID', async t => {
  const bodies: { history: unknown[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(event('delta', { text: bodies.length === 1 ? 'Evidence from original host' : 'Fresh target' }) + event('done', { outcome: 'complete' }));
  });
  const { host, render, click } = setup(t);
  await render('db-a', 'Developer', 'connected', 'original-host'); await click('Ask');
  assert.match(host.textContent!, /Evidence from original host/);
  await render('db-a', 'Developer', 'connected', 'replacement-host');
  assert.doesNotMatch(host.textContent!, /Evidence from original host/);
  await click('Ask'); assert.deepEqual(bodies[1].history, []);
});

test('SQL proposals keep the fixed editor connection when database evidence is disabled', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('capabilities') ? Response.json(caps) : new Response(event('delta', { text: '```sql\nSELECT 1 FROM dual;\n```' }) + event('done', { outcome: 'complete' })));
  const { host, root, studio, click, openedTargets } = setup(t);
  await act(async () => root.render(<StudioSnapshot value={studio('db-a')}><AiAssistant source="SELECT 1 FROM dual;" connectionId="fixed-editor-target" /></StudioSnapshot>));
  const evidence = host.querySelector('input[type="checkbox"]')!;
  await act(async () => (evidence as unknown as HTMLInputElement).click());
  await click('Ask'); await click('Open in worksheet');
  assert.deepEqual(openedTargets, ['fixed-editor-target']);
});

test('prompt history survives assistant remounts, searches, reuses without sending and separates accounts', async t => {
  let chatCalls = 0;
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    chatCalls++;
    requests.push(JSON.parse(String(init?.body)));
    return new Response(event('delta', { text: 'PRIVATE ANSWER' }) + event('done', { outcome: 'complete' }));
  });
  const { host, root, studio, click } = setup(t);
  const renderAccount = (email: string, question = '') => act(async () => root.render(<StudioSnapshot value={{ ...studio(), session: { role: 'Developer', name: email, email, accountsConfigured: true } }}><AiAssistant source="PRIVATE SOURCE" initialAction="document" objectName="APP.PKG" initialQuestion={question} viewContext={{ feature: 'object', title: 'Billing editor', capturedAt: '2026-11-30T18:00:00Z', snapshot: 'PRIVATE SNAPSHOT' }} /></StudioSnapshot>));
  const input = async (label: string, value: string) => act(async () => {
    const field = host.querySelector(`[aria-label="${label}"]`)!;
    const prototype = field.tagName === 'TEXTAREA' ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new browser.Event('input', { bubbles: true }));
  });
  const question = 'Document billing package\nwith exception behavior';
  await renderAccount('alice@example.com', question);
  const snapshot = [...host.querySelectorAll('input[type="checkbox"]')].find(box => box.parentElement?.textContent?.includes('Attach this snapshot'))!;
  await act(async () => (snapshot as unknown as HTMLInputElement).click());
  await click('Ask');
  assert.equal(chatCalls, 1);
  assert.equal(requests[0].viewContext, undefined);
  const stored = [...Array(localStorage.length)].map((_, i) => localStorage.getItem(localStorage.key(i)!)).join('');
  assert.doesNotMatch(stored, /PRIVATE SOURCE|PRIVATE SNAPSHOT/); assert.match(stored, /PRIVATE ANSWER/);
  await click('New');
  await act(async () => root.render(null));
  await renderAccount('alice@example.com'); await click('History (1)');
  assert.ok(host.querySelector('[role="dialog"][aria-label="AI conversation history"]'));
  await input('Search AI history', 'unmatched'); assert.match(host.textContent!, /No matching conversations/);
  await input('Search AI history', 'PRIVATE ANSWER'); assert.match(host.textContent!, /exception behavior/);
  await input('Search AI history', 'Billing editor'); assert.match(host.textContent!, /exception behavior/);
  await input('Search AI history', 'APP.PKG'); assert.match(host.textContent!, /exception behavior/);
  await click('Reuse prompt');
  assert.equal(chatCalls, 1); assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal((host.querySelector('[aria-label="AI question"]') as unknown as HTMLTextAreaElement).value, question);
  assert.equal((host.querySelector('[aria-label="AI task"]') as unknown as HTMLSelectElement).value, 'document');
  assert.equal((host.querySelector('[aria-label="AI object name"]') as unknown as HTMLInputElement).value, 'APP.PKG');
  await click('History (1)'); await renderAccount('bob@example.com');
  assert.equal(host.querySelector('[role="dialog"]'), null);
  await click('History'); assert.doesNotMatch(host.querySelector('[aria-label="Saved AI conversations"]')!.textContent!, /billing|PRIVATE ANSWER/);
  await renderAccount('alice@example.com'); await click('History (1)');
  assert.match(host.querySelector('[aria-label^="Delete saved conversation:"]')!.getAttribute('aria-label')!, /Document billing package[\s\S]*APP.PKG/);
  await click('Delete');
  assert.match(host.textContent!, /No saved history yet/);
});

test('prompt history records sent failures, skips invalid requests and confirms clearing', async t => {
  let chatCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    chatCalls++; return Response.json({ error: 'Strata unavailable' }, { status: 503 });
  });
  const { host, root, studio, click } = setup(t);
  const session = { role: 'Developer' as const, name: 'A', email: 'a@example.com', accountsConfigured: true };
  const render = (status: string) => act(async () => root.render(<StudioSnapshot value={{ ...studio('db-a', 'Developer', status), session }}><AiAssistant initialQuestion="Explain indexes" /></StudioSnapshot>));
  await render('idle'); await click('Ask'); await click('History');
  assert.match(host.textContent!, /No saved history yet/); assert.equal(chatCalls, 0);
  await click('Close dialog'); await render('connected'); await click('Ask');
  assert.equal(chatCalls, 1); await click('History (1)');
  await click('Clear history'); await click('Keep history'); assert.match(host.textContent!, /Explain indexes/);
  await click('Clear history'); await click('Delete all history');
  assert.match(host.textContent!, /No saved history yet/);
});

test('reopened conversations restore replies after remount and send prior context only on Ask', async t => {
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    requests.push(JSON.parse(String(init?.body)));
    return new Response(event('delta', { text: requests.length === 1 ? 'Package handles payments and exceptions.' : 'More details about exceptions.' }) + event('evidence', { name: 'object_source', content: 'RAW DATABASE EVIDENCE' }) + event('done', { outcome: 'complete' }));
  });
  const { host, root, studio, click, input } = setup(t);
  const session = { role: 'Developer' as const, email: 'continue@example.com', name: 'A', accountsConfigured: true };
  const render = (connection: string, question = '') => act(async () => root.render(<StudioSnapshot value={{ ...studio(connection), session }}><AiAssistant source="ATTACHED SOURCE" objectName="APP.PAYMENTS" initialAction="document" initialQuestion={question} viewContext={{ feature: 'object', title: 'Payments', capturedAt: '2026-11-30T18:00:00Z', snapshot: 'RAW SNAPSHOT' }} /></StudioSnapshot>));
  await render('db-a', 'Document payments'); await click('Ask'); await click('New');
  await act(async () => root.render(null)); await render('db-b');
  await click('History (1)');
  assert.match(host.querySelector('[aria-label="Saved conversation transcript"]')!.textContent!, /Package handles payments/);
  await click('Reopen conversation');
  assert.equal(requests.length, 1); assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.match(host.querySelector('[aria-label="AI conversation"]')!.textContent!, /Document payments[\s\S]*Package handles payments/);
  assert.match(host.textContent!, /Reopened saved conversation · Follow-ups use Database db-b/);
  assert.equal((host.querySelector('[aria-label="AI question"]') as unknown as HTMLTextAreaElement).value, '');
  assert.equal((host.querySelector('[aria-label="AI task"]') as unknown as HTMLSelectElement).value, 'document');
  const attachments = [...host.querySelectorAll('input[type="checkbox"]')].filter(box => /Attach source|Attach this snapshot/.test(box.parentElement?.textContent ?? ''));
  assert.equal(attachments.length, 2); assert.ok(attachments.every(box => !(box as unknown as HTMLInputElement).checked));
  await input('AI question', 'What exceptions can it raise?'); await click('Ask');
  assert.equal(requests.length, 2); assert.equal(requests[1].connectionId, 'db-b'); assert.equal(requests[1].source, ''); assert.equal(requests[1].viewContext, undefined);
  assert.deepEqual(requests[1].history, [{ role: 'user', content: '[Document an object] Document payments\nObject: APP.PAYMENTS' }, { role: 'assistant', content: 'Package handles payments and exceptions.' }]);
  await click('History (1)'); assert.match(host.querySelector('[aria-label="Saved AI conversations"]')!.textContent!, /2 exchanges/);
  assert.equal(aiConversations(loadAiPrompts(aiPromptHistoryKey(session)!).entries)[0].turns.length, 4);
  assert.doesNotMatch([...Array(localStorage.length)].map((_, i) => localStorage.getItem(localStorage.key(i)!)).join(''), /ATTACHED SOURCE|RAW SNAPSHOT|RAW DATABASE EVIDENCE/);
  await click('Close dialog'); await click('New');
  await input('AI question', 'A different topic'); await click('Ask');
  assert.deepEqual(requests[2].history, []); await click('History (2)');
});

test('interrupted replies survive closing a panel and deleting an active exchange prevents resurrection', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json(caps);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(event('delta', { text: 'A partial saved response' })));
      init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
    } }));
  });
  const { host, root, studio, click, input } = setup(t);
  const session = { role: 'Developer' as const, email: 'partial@example.com', name: 'A', accountsConfigured: true };
  const render = () => act(async () => root.render(<StudioSnapshot value={{ ...studio(), session }}><AiAssistant initialQuestion="Explain locks" /></StudioSnapshot>));
  const ask = () => act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Ask')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  await render(); await ask();
  await act(async () => root.render(null)); await render(); await click('History (1)'); await click('Reopen conversation');
  assert.match(host.querySelector('[aria-label="AI conversation"]')!.textContent!, /cancelled[\s\S]*A partial saved response/);
  await click('New'); await input('AI question', 'Explain blocking'); await ask(); await click('History (2)');
  assert.ok([...host.querySelectorAll('button')].filter(button => button.textContent === 'Reopen conversation').every(button => button.disabled));
  await click('Clear history'); await click('Delete all history'); await click('Close dialog'); await click('Stop');
  assert.deepEqual(loadAiPrompts(aiPromptHistoryKey(session)!).entries, []);
});

test('old prompt-only history stays available without claiming to restore an unavailable answer', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(caps));
  const { host, root, studio, click } = setup(t);
  const session = { role: 'Developer' as const, email: 'legacy@example.com', name: 'A', accountsConfigured: true };
  rememberAiPrompt(aiPromptHistoryKey(session)!, { question: 'Old saved question', action: 'tune', objectName: 'APP.OLD', viewTitle: 'Sessions' });
  await act(async () => root.render(<StudioSnapshot value={{ ...studio(), session }}><AiAssistant /></StudioSnapshot>));
  await click('History (1)'); assert.match(host.textContent!, /Prompt only/);
  assert.ok(![...host.querySelectorAll('button')].some(button => button.textContent === 'Reopen conversation'));
  await click('Reuse prompt');
  assert.equal((host.querySelector('[aria-label="AI question"]') as unknown as HTMLTextAreaElement).value, 'Old saved question');
});
