import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Tab } from '../types';
const browser = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage'] as const) Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const { createRoot } = await import('react-dom/client');
const { StudioSnapshot, useStudio } = await import('../state/store');
const { useAiContext } = await import('../state/aiContext');
const { default: AiToolPanel } = await import('./AiToolPanel');
const { default: RetainedTool } = await import('./RetainedTool');
after(async () => browser.happyDOM.close());
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function setup(t: TestContext) {
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const requests: { url: string; body?: Record<string, unknown> }[] = [];
  const opened: unknown[][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('capabilities')) return Response.json({ ready: true, enabled: true, model: 'fixture', databaseTools: true });
    return new Response(event('delta', { text: 'Review the blocking chain.\n\n```sql\nSELECT 1 FROM dual;\n```' }) + event('ide-action', { kind: 'sessions', title: 'Sessions', payload: '{"instance":2,"sid":32,"serial":456}' }) + event('ide-action', { kind: 'worksheet', title: 'Worksheet' }) + event('done', { outcome: 'complete' }));
  });
  const studio = (id: string) => ({ activeConnId: id, accessRole: 'Developer', session: null, connections: [{ id, name: id, status: 'connected', user: 'APP', host: 'db' }], toast: () => {}, setActiveConnId: (id: string) => opened.push(['connection', id]), openTab: (...args: unknown[]) => opened.push(args), openSqlWorksheet: (...args: unknown[]) => opened.push(['worksheet', ...args]) }) as unknown as ReturnType<typeof useStudio>;
  function Reader({ sid }: { sid: number }) {
    useAiContext('sessions', () => ({ data: { selected: { instance: 2, sid, serial: 456 }, password: 'must-not-send' }, source: 'SELECT 1 FROM dual' }));
    return <div>Live session {sid}</div>;
  }
  const render = (sid = 32, connection = 'db-a', kind: Tab['kind'] = 'sessions', active = true) => act(async () => root.render(<StudioSnapshot value={studio(connection)}><RetainedTool active={active}><AiToolPanel tab={{ id: 'sessions', kind, title: 'Sessions' }}>{active && <Reader sid={sid} />}</AiToolPanel></RetainedTool></StudioSnapshot>));
  const click = async (label: string) => { const button = [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === label || button.getAttribute('aria-label') === label); assert.ok(button, label); await act(async () => button.click()); };
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  return { host, requests, opened, render, click };
}

test('tool AI captures on request, keeps a fixed snapshot across refreshes and uses latest selection on demand', async t => {
  const { host, requests, render, click, opened } = setup(t);
  await render(); assert.equal(requests.length, 0);
  await click('Ask AI'); assert.equal(requests.length, 1); // Status only; no model/database request.
  await render(99); await click('Ask');
  const first = requests.find(request => request.body)?.body!;
  assert.equal(first.connectionId, 'db-a'); assert.equal(first.source, 'SELECT 1 FROM dual');
  assert.equal((first.viewContext as { feature: string }).feature, 'sessions');
  assert.equal(JSON.parse((first.viewContext as { snapshot: string }).snapshot).sessions.selected.sid, 32);
  assert.doesNotMatch(JSON.stringify(first), /must-not-send/);
  assert.deepEqual(opened, []); await click('Open Sessions');
  assert.deepEqual(opened, [['connection', 'db-a'], ['sessions', 'Sessions', '{"instance":2,"sid":32,"serial":456}']]);
  await click('Use latest view'); await click('Ask');
  const second = requests.filter(request => request.body).at(-1)!.body!;
  assert.equal(JSON.parse((second.viewContext as { snapshot: string }).snapshot).sessions.selected.sid, 99);
  assert.match(host.textContent!, /Review the blocking chain/);
  await render(77, 'db-b'); assert.equal(host.querySelector('[aria-label="AI assistant"]'), null);
  await click('Ask AI'); assert.doesNotMatch(host.textContent!, /Review the blocking chain/);
});

test('view context can be omitted and cross-database tools default to supplied evidence only', async t => {
  const { host, requests, render, click } = setup(t);
  await render(32, 'db-a', 'compare'); await click('Ask AI');
  const boxes = [...host.querySelectorAll('input[type="checkbox"]')];
  const database = boxes.find(box => box.parentElement?.textContent?.includes('Database evidence')) as unknown as HTMLInputElement;
  assert.equal(database.checked, false);
  const context = boxes.find(box => box.parentElement?.textContent?.includes('Attach this snapshot')) as unknown as HTMLInputElement;
  await act(async () => context.click()); await click('Ask');
  const body = requests.find(request => request.body)!.body!;
  assert.equal(body.connectionId, ''); assert.equal(body.viewContext, undefined);
});

test('AI discussion survives navigating away while the document view unmounts', async t => {
  const { host, requests, render, click } = setup(t);
  await render(32, 'db-a', 'worksheet'); await click('Ask AI'); await click('Ask');
  await render(99, 'db-b', 'worksheet', false);
  assert.equal(host.querySelector('[hidden]')?.getAttribute('hidden'), '');
  await render(99, 'db-a', 'worksheet');
  assert.match(host.textContent!, /Review the blocking chain/);
  assert.equal(requests.filter(request => request.body).length, 1);
  await click('Use latest view'); await click('Ask');
  assert.equal(JSON.parse((requests.filter(request => request.body).at(-1)!.body!.viewContext as { snapshot: string }).snapshot).sessions.selected.sid, 99);
});

test('cross-workspace evidence requires an explicit local connection choice', async t => {
  const { host, requests, render, click, opened } = setup(t);
  await render(32, 'db-a', 'compare'); await click('Ask AI');
  await click('Ask'); await click('Open Sessions'); await click('Open in worksheet'); await click('Open Worksheet');
  assert.deepEqual(opened, []); // No implicit fallback to the globally selected database.
  const database = [...host.querySelectorAll('input[type="checkbox"]')].find(box => box.parentElement?.textContent?.includes('Database evidence')) as unknown as HTMLInputElement;
  await act(async () => database.click());
  const select = host.querySelector('[aria-label="AI connection"]') as unknown as HTMLSelectElement;
  assert.equal(select.disabled, false); assert.equal(select.value, '');
  await click('Ask'); assert.equal(requests.filter(request => request.body).length, 1);
  assert.match(host.textContent!, /Select a connection/);
  await act(async () => { select.value = 'db-a'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('Ask');
  assert.equal(requests.filter(request => request.body).at(-1)!.body!.connectionId, 'db-a');
  assert.deepEqual(opened, []); // Choosing evidence does not change the IDE's global connection.
  await click('Open Sessions');
  assert.deepEqual(opened, [['connection', 'db-a'], ['sessions', 'Sessions', '{"instance":2,"sid":32,"serial":456}']]);
  await click('Open Worksheet');
  assert.deepEqual(opened.at(-1), ['worksheet', '', 'Worksheet', 'db-a']);
});
