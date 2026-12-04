import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
const browser = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLTextAreaElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage', 'ResizeObserver'] as const) {
  Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, 'requestAnimationFrame', { value: browser.requestAnimationFrame.bind(browser), configurable: true });
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: browser.cancelAnimationFrame.bind(browser), configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const { createRoot } = await import('react-dom/client');
const { StudioSnapshot, useStudio } = await import('../state/store');
const { default: ObjectEditor } = await import('./ObjectEditor');
const { default: AiToolPanel } = await import('./AiToolPanel');
const { api } = await import('../utils/api');
const { editKey, setEdits, getEdits } = await import('../utils/editBuffers');
after(async () => { await browser.happyDOM.close(); });

test('package presence names viewers/editors; blocked saves retain edits and original baseline', async t => {
  const original = 'CREATE OR REPLACE PACKAGE TEST_PKG AS END;';
  const mine = 'CREATE OR REPLACE PACKAGE TEST_PKG AS -- my edits\nEND;';
  const newer = 'CREATE OR REPLACE PACKAGE TEST_PKG AS -- newer database code\nEND;';
  const key = editKey('test', 'TEST_PKG');
  setEdits(key, { spec: mine, body: '', part: 'spec', original: { spec: original, body: '' }, baseline: { spec: original, body: '' } });
  t.mock.method(api, 'source', async () => ({ name: 'TEST_PKG', type: 'PACKAGE', source: newer, bodySource: 'CREATE OR REPLACE PACKAGE BODY TEST_PKG AS END;' }));
  t.mock.method(api, 'packagePresence', async () => ({ peers: [
    { id: 'alice', name: 'Alice', email: 'alice@example.com', editing: false, part: 'spec' },
    { id: 'bob', name: 'Bob', email: 'bob@example.com', editing: true, part: 'body' },
  ] }));
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  let saveCalls = 0;
  t.mock.method(api, 'packageQuery', async (_id: string, sql: string, _name: string, _type: string, expected: string | null) => {
    saveCalls++; assert.equal(sql, mine); assert.equal(expected, original);
    return { error: { code: 'SOURCE-CONFLICT', message: 'This package changed. Your edits are preserved.', line: 1 } } as never;
  });
  const compiled = t.mock.method(api, 'compile', async () => { throw Error('Must not compile a blocked save'); });
  let confirm: (() => void) | undefined;
  let confirmationBody = '';
  const studio = { activeConnId: 'test', accessRole: 'Developer', connections: [{ id: 'test', name: 'Test', live: true, readOnly: false, status: 'connected' }], setTabDirty: () => {}, toast: () => {}, askConfirm: (dialog: { onConfirm: () => void; body: string }) => { confirm = dialog.onConfirm; confirmationBody = dialog.body; } } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => { root.render(<StudioSnapshot value={studio}><ObjectEditor object="TEST_PKG" tabId="test-tab" /></StudioSnapshot>); });
  assert.match(host.textContent!, /Alice.*viewing.*Bob.*editing \(unsaved changes\).*body/);
  assert.match(host.textContent!, /alice@example.com/);
  assert.match(host.textContent!, /bob@example.com/);
  const editor = host.querySelector('textarea')!;
  assert.equal(editor.value, mine);
  const syncButton = host.querySelector('button[aria-label="Sync Spec"]')!;
  assert.ok(syncButton.hasAttribute('disabled'));
  assert.match(syncButton.parentElement!.getAttribute('title')!, /Save or discard your edits/);
  const button = host.querySelector('button[title^="Save & compile"]')!;
  assert.ok(button);
  await act(async () => { (button as unknown as HTMLButtonElement).click(); });
  assert.ok(confirm);
  assert.match(confirmationBody, /alice@example.com.*bob@example.com/);
  await act(async () => { confirm!(); });
  assert.equal(saveCalls, 1);
  assert.equal(compiled.mock.callCount(), 0);
  assert.equal(editor.value, mine);
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /Download my edits/);
  assert.equal(getEdits(key)?.baseline?.spec, original);
});

test('owned objects use the selected owner and connection in the read-only object editor', async t => {
  const { ownedObjectPayload } = await import('../utils/ownedObject');
  let bodyModified = '2026-11-20 13:00:00';
  let bodyErrors = 2;
  const source = t.mock.method(api, 'source', async () => ({
    name: 'PKG',
    type: 'PACKAGE',
    source: 'CREATE OR REPLACE PACKAGE PKG AS END;',
    bodySource: 'CREATE OR REPLACE PACKAGE BODY PKG AS\n  PROCEDURE run_job;\n  PROCEDURE run_job IS BEGIN NULL; END;\nEND;',
    properties: [
      { owner: 'Mixed.Owner', type: 'PACKAGE', objectId: 1, status: 'VALID', created: '2026-11-01 11:00:00', lastDdlTime: '2026-11-10 12:00:00', compilerDiagnostics: { errors: 0, warnings: 1 } },
      { owner: 'Mixed.Owner', type: 'PACKAGE BODY', objectId: 2, status: 'INVALID', created: '2026-11-02 11:00:00', lastDdlTime: bodyModified, compilerDiagnostics: { errors: bodyErrors, warnings: 0 } },
    ],
  }));
  const presence = t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  const history = t.mock.method(api, 'versionsOf', async () => { throw new Error('Foreign history must not be loaded by unqualified name'); });
  const studio = { activeConnId: 'different', accessRole: 'Developer', connections: [{ id: 'other', live: true, user: 'APP' }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object={ownedObjectPayload({ connId: 'other', owner: 'Mixed.Owner', name: 'PKG', type: 'PACKAGE' })} tabId="owned" /></StudioSnapshot>));
  assert.deepEqual(source.mock.calls[0].arguments, ['other', 'PKG', 'PACKAGE', 'Mixed.Owner']);
  assert.match(host.querySelector('textarea')!.value, /PACKAGE PKG/);
  assert.equal(host.querySelector('textarea')!.readOnly, true);
  assert.equal(host.querySelector('button[title^="Save & compile"]'), null);
  assert.equal(presence.mock.callCount(), 0);
  assert.equal(host.querySelector('button[aria-label="Sync Spec"]'), null);
  const details = () => host.querySelector('[aria-label="Object details"]')!.textContent!;
  assert.match(details(), /StatusVALID.*OwnerMixed\.Owner.*Created2026-11-01 11:00:00 AM.*Last modified \(DDL\)2026-11-10 12:00:00 PM/);
  assert.doesNotMatch(details(), /Last refresh/);
  assert.match(details(), /Compiler errors0.*Compiler warnings1/);
  assert.equal(source.mock.callCount(), 1);
  const body = [...host.querySelectorAll('button')].find(button => button.getAttribute('title') === 'Body');
  assert.ok(body);
  await act(async () => body.click());
  assert.match(host.querySelector('textarea')!.value, /PACKAGE BODY PKG/);
  assert.match(details(), /StatusINVALID.*Created2026-11-02 11:00:00 AM.*2026-11-20 1:00:00 PM/);
  assert.doesNotMatch(details(), /2026-11-10/);
  assert.match(details(), /Compiler errors2.*Compiler warnings0/);
  bodyModified = '2026-11-21 14:00:00';
  bodyErrors = 0;
  await act(async () => host.querySelector('button[title="Refresh source from the database"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.match(details(), /2026-11-21 2:00:00 PM.*Compiler errors0/);
  await act(async () => host.querySelector('button[aria-label="Compare Versions"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.match(host.querySelector('[role="dialog"]')!.textContent!, /connection for Mixed\.Owner/);
  assert.equal(history.mock.callCount(), 0);
  await act(async () => [...host.querySelectorAll('button')].find(button => button.getAttribute('title') === 'Specification')?.click());
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object={ownedObjectPayload({ connId: 'other', owner: 'Mixed.Owner', name: 'PKG', type: 'PACKAGE' })} tabId="owned" routineSource={{ member: 'RUN_JOB' }} /></StudioSnapshot>));
  const editor = host.querySelector('textarea')!;
  assert.match(editor.value, /PACKAGE BODY PKG/);
  assert.equal(editor.selectionStart, editor.value.indexOf('run_job IS'));
});

test('a pending DDL lookup cannot open a tab after the object editor loses focus', async t => {
  const source = 'CREATE PROCEDURE report_data IS BEGIN INSERT INTO order_log VALUES (1); END;';
  t.mock.method(api, 'source', async () => ({ name: 'REPORT_DATA', type: 'PROCEDURE', source }));
  let finish!: (value: Awaited<ReturnType<typeof api.resolveObject>>) => void;
  const resolve = t.mock.method(api, 'resolveObject', () => new Promise<Awaited<ReturnType<typeof api.resolveObject>>>(done => { finish = done; }));
  const opened: unknown[][] = [];
  const studio = {
    activeConnId: 'nav', accessRole: 'Developer', connections: [{ id: 'nav', live: true, user: 'APP' }],
    setTabDirty: () => {}, toast: () => {}, openTab: (...args: unknown[]) => { opened.push(args); },
  } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div');
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const render = (activeTabId: string) => act(async () => root.render(
    <StudioSnapshot value={{ ...studio, activeTabId }}><ObjectEditor object="nav:REPORT_DATA" tabId="source" /></StudioSnapshot>
  ));
  await render('source');
  const editor = host.querySelector('textarea')!;
  const offset = source.indexOf('order_log') + 1;
  editor.setSelectionRange(offset, offset);
  await act(async () => editor.dispatchEvent(new browser.MouseEvent('click', { bubbles: true, ctrlKey: true })));
  assert.equal(resolve.mock.callCount(), 1);
  await render('worksheet');
  await render('source');
  await act(async () => finish({ owner: 'APP', name: 'ORDER_LOG', type: 'TABLE' }));
  assert.deepEqual(opened, []);
});

test('routine navigation reuses an editable local package tab and preserves exact type for a new one', async t => {
  const source = 'CREATE PROCEDURE report_data IS BEGIN jobs.run_job(); END;';
  const loadSource = t.mock.method(api, 'source', async () => ({ name: 'REPORT_DATA', type: 'PROCEDURE', source }));
  t.mock.method(api, 'resolveObject', async () => ({ owner: 'APP', name: 'JOBS', type: 'PACKAGE', member: 'RUN_JOB' }));
  const opened: unknown[][] = [];
  const studio = {
    activeConnId: 'other', activeTabId: 'source', accessRole: 'Developer',
    connections: [{ id: 'nav', live: true, user: 'APP' }, { id: 'other', live: true, user: 'APP' }],
    setTabDirty: () => {}, toast: () => {}, openTab: (...args: unknown[]) => { opened.push(args); },
    tabs: [{ id: 'jobs', kind: 'object', connectionId: 'nav', payload: 'JOBS', title: 'JOBS (Package)', dirty: true }],
  } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div');
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const navigate = async (tabs: typeof studio.tabs) => {
    await act(async () => root.render(
      <StudioSnapshot value={{ ...studio, tabs }}><ObjectEditor object="REPORT_DATA" tabId="source" connectionId="nav" /></StudioSnapshot>
    ));
    const editor = host.querySelector('textarea')!;
    const offset = source.indexOf('run_job') + 1;
    editor.setSelectionRange(offset, offset);
    await act(async () => editor.dispatchEvent(new browser.MouseEvent('click', { bubbles: true, ctrlKey: true })));
  };
  await navigate(studio.tabs);
  assert.deepEqual(loadSource.mock.calls[0].arguments.slice(0, 1), ['nav']);
  assert.deepEqual(opened[0], ['object', 'APP.JOBS (PACKAGE)', 'JOBS', { member: 'RUN_JOB' }, 'PACKAGE', 'nav']);
  await navigate([]);
  assert.deepEqual(opened[1], ['object', 'JOBS (PACKAGE)', 'JOBS', { member: 'RUN_JOB' }, 'PACKAGE', 'nav']);
  await act(async () => host.querySelector('button[title^="Run REPORT_DATA"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.deepEqual(opened[2], ['run', 'REPORT_DATA (Run)', 'REPORT_DATA', undefined, undefined, 'nav']);
});

test('materialized view details show the last refresh separately from the last DDL change', async t => {
  const object = 'SALES_SUMMARY';
  let lastRefreshDate: string | null = null;
  t.mock.method(api, 'source', async () => ({
    name: object, type: 'MATERIALIZED VIEW', source: 'CREATE MATERIALIZED VIEW SALES_SUMMARY AS SELECT 1 FROM dual;',
    properties: [{
      owner: 'APP', type: 'MATERIALIZED VIEW', status: 'VALID', objectId: 20,
      created: '2026-11-01 01:00:00', lastDdlTime: '2026-11-02 02:00:00', lastRefreshDate,
    }],
  }));
  const studio = { activeConnId: 'oracle', accessRole: 'Viewer', connections: [{ id: 'oracle', live: true }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object={object} tabId="materialized-view" /></StudioSnapshot>));

  const details = host.querySelector('[aria-label="Object details"]')!;
  assert.match(details.textContent!, /Last refreshNot yet populated/);
  lastRefreshDate = '2026-12-01 03:04:05';
  await act(async () => host.querySelector('button[title="Refresh source from the database"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.match(details.textContent!, /Last modified \(DDL\)2026-11-02 2:00:00 AM.*Last refresh2026-12-01 3:04:05 AM/);
  await act(async () => host.querySelector('button[title="View object properties"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.match(host.querySelector('[role="dialog"]')!.textContent!, /Last refresh2026-12-01 3:04:05 AM/);
});

test('the package compare icon opens saved versions for the current component and preserves the editor draft', async t => {
  const object = 'COMPARE_PKG';
  const spec = 'PACKAGE COMPARE_PKG AS END;';
  const body = 'PACKAGE BODY COMPARE_PKG AS x NUMBER := 2; END;';
  const draft = body.replace(':= 2', ':= 3');
  setEdits(editKey('local', object), { spec, body: draft, part: 'body', original: { spec, body }, baseline: { spec, body } });
  t.mock.method(api, 'source', async () => ({ name: object, type: 'PACKAGE', source: spec, bodySource: body }));
  t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  const savedBodies = [body.replace(':= 2', ':= 1'), body];
  const history = t.mock.method(api, 'versionsOf', async (_id: string, name: string, type: string) => ({
    name, type, connKey: 'local', engine: 'oracle',
    versions: (type === 'PACKAGE' ? [spec] : savedBodies).map((source, index) => ({ version: index + 1, at: '2026-12-02T12:00:00Z', action: 'REPLACE', hash: String(index), source })),
  }));
  const studio = { activeConnId: 'local', accessRole: 'Developer', connections: [{ id: 'local', live: true, user: 'APP' }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object={object} tabId="compare" /></StudioSnapshot>));
  const button = host.querySelector('button[aria-label="Compare Versions"]');
  assert.ok(button);
  assert.equal(button.textContent, '');
  await act(async () => button.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));

  const dialog = host.querySelector('[role="dialog"]')!;
  assert.deepEqual(history.mock.calls[0].arguments, ['local', object, 'PACKAGE BODY']);
  assert.match(dialog.textContent!, /Base v1.*Selected v2/);
  assert.doesNotMatch(dialog.textContent!, /:= 3/);
  const select = async (field: HTMLSelectElement, value: string) => {
    await act(async () => { field.value = value; field.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event); });
  };
  const settings = Array.from(dialog.querySelectorAll('select')) as unknown as HTMLSelectElement[];
  const [component, base, show] = settings;
  await select(base, '1');
  await select(show, 'all');
  savedBodies.push(body.replace(':= 2', ':= 4'));
  await act(async () => root.render(<StudioSnapshot value={{ ...studio, schemaBump: 1 }}><ObjectEditor object={object} tabId="compare" /></StudioSnapshot>));
  assert.deepEqual(history.mock.calls[1].arguments, ['local', object, 'PACKAGE BODY']);
  assert.match(dialog.textContent!, /v3/);
  assert.match(dialog.textContent!, /Base v1.*Selected v2/);
  assert.equal(base.value, '1');
  assert.equal(show.value, 'all');
  assert.equal(dialog.querySelectorAll('select')[2], show);

  assert.equal(component.value, 'body');
  await select(component, 'spec');
  assert.deepEqual(history.mock.calls[2].arguments, ['local', object, 'PACKAGE']);
  assert.match(dialog.querySelector('pre')!.textContent!, /PACKAGE COMPARE_PKG AS END;/);

  await act(async () => dialog.querySelector('[aria-label="Close dialog"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal(host.querySelector('textarea')!.value, draft);
  assert.equal(browser.document.activeElement, button);

  await act(async () => root.render(<StudioSnapshot value={{ ...studio, accessRole: 'Viewer' }}><ObjectEditor object={object} tabId="compare" /></StudioSnapshot>));
  assert.equal(host.querySelector('button[aria-label="Compare Versions"]'), null);
  assert.equal(history.mock.callCount(), 3);
});

test('legacy foreign-source tabs remain read-only and refresh using the resolved owner', async t => {
  const code = 'CREATE OR REPLACE PACKAGE ADT_PKB_ACTIVO_FIJO AS row_data orders%ROWTYPE; END;';
  const source = t.mock.method(api, 'source', async () => ({ owner: 'CAPP', name: 'ADT_PKB_ACTIVO_FIJO', type: 'PACKAGE', source: code }));
  const lookup = t.mock.method(api, 'resolveObject', async () => null);
  const presence = t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  const studio = { activeConnId: 'reader', activeTabId: 'legacy-owned', accessRole: 'Developer', connections: [{ id: 'reader', live: true, user: 'CAPP_READ_ONLY' }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object="ADT_PKB_ACTIVO_FIJO" tabId="legacy-owned" /></StudioSnapshot>));
  const editor = host.querySelector('textarea')!;
  assert.equal(editor.readOnly, true);
  const offset = code.indexOf('orders') + 1;
  editor.setSelectionRange(offset, offset);
  await act(async () => editor.dispatchEvent(new browser.MouseEvent('click', { bubbles: true, ctrlKey: true })));
  assert.deepEqual(lookup.mock.calls[0].arguments.slice(0, 3), ['reader', ['ORDERS'], 'CAPP']);
  assert.equal(host.querySelector('button[title^="Save & compile"]'), null);
  assert.equal(presence.mock.callCount(), 0);
  assert.match(host.textContent!, /Source from CAPP shown read-only/);
  const refresh = host.querySelector('button[title="Refresh source from the database"]')!;
  await act(async () => (refresh as unknown as HTMLButtonElement).click());
  assert.deepEqual(source.mock.calls.at(-1)!.arguments, ['reader', 'ADT_PKB_ACTIVO_FIJO', 'PACKAGE', 'CAPP']);
});

test('package AI actions keep the conversation and send unsaved source for the selected task', async t => {
  const object = 'AI_PKG';
  const spec = 'CREATE OR REPLACE PACKAGE AI_PKG AS PROCEDURE work; END;';
  const body = 'CREATE OR REPLACE PACKAGE BODY AI_PKG AS PROCEDURE work IS BEGIN NULL; END; END;';
  const draft = body.replace('NULL;', 'NULL; /* unsaved */');
  const key = editKey('test', object);
  setEdits(key, { spec, body: draft, part: 'body', original: { spec, body }, baseline: { spec, body } });
  t.mock.method(api, 'source', async () => ({ name: object, type: 'PACKAGE', source: spec, bodySource: body }));
  t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json({ ready: true, databaseTools: true });
    requests.push(JSON.parse(String(init?.body)));
    return new Response('event: delta\ndata: {"text":"Package review"}\n\nevent: done\ndata: {"outcome":"complete"}\n\n');
  });
  const studio = { activeConnId: 'test', accessRole: 'Developer', session: null, connections: [{ id: 'test', name: 'Test', live: true, status: 'connected', user: 'APP' }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(
    <StudioSnapshot value={studio}>
      <AiToolPanel tab={{ id: 'test-tab', kind: 'object', title: object, payload: object }}>
        <ObjectEditor object={object} tabId="test-tab" />
      </AiToolPanel>
    </StudioSnapshot>
  ));
  const menu = host.querySelector('select[aria-label="AI package actions"]') as unknown as HTMLSelectElement;
  assert.deepEqual([...menu.options].map(option => option.value), [
    '', 'document', 'package-find-bugs', 'package-fix-bug',
    'package-procedure-from-existing', 'package-function-from-existing',
    'package-new-procedure', 'package-new-function', 'package-tests', 'package-validate-tests',
  ]);
  const selectTask = (select: typeof menu, task: string) => act(async () => {
    select.value = task;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await selectTask(menu, 'package-fix-bug');
  const task = host.querySelector('select[aria-label="AI task"]') as unknown as HTMLSelectElement;
  assert.equal(task.value, 'package-fix-bug');
  assert.equal(requests.length, 0);
  const ask = [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Ask')!;
  await act(async () => ask.click());
  assert.equal(requests[0].action, 'package-fix-bug');
  assert.equal(requests[0].objectName, '"APP"."AI_PKG"');
  assert.equal(requests[0].connectionId, 'test');
  assert.ok(String(requests[0].source).includes(spec) && String(requests[0].source).includes(draft));
  assert.match(host.textContent!, /Package review/);
  await selectTask(task, 'chat');
  await selectTask(menu, 'package-fix-bug');
  assert.equal(task.value, 'package-fix-bug');
  await selectTask(menu, 'package-validate-tests');
  assert.equal(task.value, 'package-validate-tests');
  assert.match(host.textContent!, /Package review/);
});

function setTextareaValue(ta: HTMLTextAreaElement, nextValue: string, caret = nextValue.length) {
  const proto = browser.HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(ta, nextValue);
  ta.selectionStart = ta.selectionEnd = caret;
  ta.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
}

function keydown(ta: HTMLTextAreaElement, init: { key: string; ctrlKey?: boolean; shiftKey?: boolean }) {
  ta.dispatchEvent(new browser.KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }) as unknown as Event);
}

test('Ctrl+Z undo and Ctrl+Y redo work across Enter, Tab, and spec/body switches when editing a package', async t => {
  const spec0 = 'CREATE OR REPLACE PACKAGE UNDO_PKG AS\nEND;';
  const body0 = 'CREATE OR REPLACE PACKAGE BODY UNDO_PKG AS\nEND;';
  t.mock.method(api, 'source', async () => ({ name: 'UNDO_PKG', type: 'PACKAGE', source: spec0, bodySource: body0 }));
  t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const studio = { activeConnId: 'test', accessRole: 'Developer', connections: [{ id: 'test', name: 'Test', live: true, readOnly: false }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => { root.render(<StudioSnapshot value={studio}><ObjectEditor object="UNDO_PKG" tabId="undo-pkg" /></StudioSnapshot>); });

  const ta = () => host.querySelector('textarea')! as unknown as HTMLTextAreaElement;
  assert.equal(ta().value, spec0);

  // Press Enter after "AS" (auto-indent) then Tab, then undo both with Ctrl+Z
  await act(async () => {
    ta().selectionStart = ta().selectionEnd = 'CREATE OR REPLACE PACKAGE UNDO_PKG AS'.length;
    keydown(ta(), { key: 'Enter' });
  });
  const afterEnter = 'CREATE OR REPLACE PACKAGE UNDO_PKG AS\n  \nEND;';
  assert.equal(ta().value, afterEnter);

  await act(async () => {
    ta().selectionStart = ta().selectionEnd = 'CREATE OR REPLACE PACKAGE UNDO_PKG AS\n  '.length;
    keydown(ta(), { key: 'Tab' });
  });
  const afterTab = 'CREATE OR REPLACE PACKAGE UNDO_PKG AS\n    \nEND;';
  assert.equal(ta().value, afterTab);

  // Switch to body, type an edit, then switch back to spec
  const bodyTab = [...host.querySelectorAll('button')].find(b => b.getAttribute('title') === 'Body')!;
  const specTab = [...host.querySelectorAll('button')].find(b => b.getAttribute('title') === 'Specification')!;
  await act(async () => bodyTab.click());
  assert.equal(ta().value, body0);
  const body1 = 'CREATE OR REPLACE PACKAGE BODY UNDO_PKG AS\n  PROCEDURE p IS BEGIN NULL; END;\nEND;';
  await act(async () => setTextareaValue(ta(), body1));
  assert.equal(ta().value, body1);

  await act(async () => specTab.click());
  assert.equal(ta().value, afterTab);

  // Undo Tab, then undo Enter in spec
  await act(async () => keydown(ta(), { key: 'z', ctrlKey: true }));
  assert.equal(ta().value, afterEnter);
  await act(async () => keydown(ta(), { key: 'z', ctrlKey: true }));
  assert.equal(ta().value, spec0);

  // Redo Enter with Ctrl+Y
  await act(async () => keydown(ta(), { key: 'y', ctrlKey: true }));
  assert.equal(ta().value, afterEnter);

  // Switch back to body and verify body undo history was also preserved
  await act(async () => bodyTab.click());
  assert.equal(ta().value, body1);
  await act(async () => keydown(ta(), { key: 'z', ctrlKey: true }));
  assert.equal(ta().value, body0);
});

for (const objType of ['FUNCTION', 'PROCEDURE', 'TRIGGER'] as const) {
  test(`Ctrl+Z undo works after Enter and Tab when editing a ${objType}`, async t => {
    const objName = `TEST_${objType}`;
    const initial = `CREATE OR REPLACE ${objType} ${objName} AS`;
    t.mock.method(api, 'source', async () => ({ name: objName, type: objType, source: initial }));
    const studio = { activeConnId: 'test', accessRole: 'Developer', connections: [{ id: 'test', name: 'Test', live: true, readOnly: false }], setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
    const host = browser.document.createElement('div'); browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    await act(async () => { root.render(<StudioSnapshot value={studio}><ObjectEditor object={objName} tabId={`undo-${objType}`} /></StudioSnapshot>); });

    const ta = host.querySelector('textarea')! as unknown as HTMLTextAreaElement;
    assert.equal(ta.value, initial);

    await act(async () => {
      ta.selectionStart = ta.selectionEnd = initial.length;
      keydown(ta, { key: 'Enter' });
    });
    const afterEnter = `${initial}\n  `;
    assert.equal(ta.value, afterEnter);

    await act(async () => keydown(ta, { key: 'z', ctrlKey: true }));
    assert.equal(ta.value, initial);
    await act(async () => keydown(ta, { key: 'z', ctrlKey: true, shiftKey: true }));
    assert.equal(ta.value, afterEnter);
  });
}

test('table statistics preserve a zero estimate and trigger state is shown separately from validity', async t => {
  const { default: ObjectDetailsBar } = await import('./ObjectDetailsBar');
  const host = browser.document.createElement('div');
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const base = { owner: 'APP', status: 'VALID', objectId: 12, created: null, lastDdlTime: null };
  await act(async () => root.render(<ObjectDetailsBar details={{
    ...base, type: 'TABLE', tableStatistics: { estimatedRows: 0, lastAnalyzed: '2026-12-01 13:00:00' },
  }} />));
  assert.match(host.textContent!, /Estimated row count0.*Last analyzed2026-12-01 1:00:00 PM/);

  await act(async () => root.render(<ObjectDetailsBar details={{
    ...base, type: 'TRIGGER', triggerDetails: { state: 'DISABLED', event: 'INSERT OR UPDATE', target: 'APP.SALES' },
  }} />));
  assert.match(host.textContent!, /StatusVALID.*Trigger stateDISABLED.*Firing eventINSERT OR UPDATE.*Trigger targetAPP.SALES/);
  assert.doesNotMatch(host.textContent!, /Estimated row count/);
});

test('the Data Browser stops requesting and showing metadata on disconnect', async t => {
  const { default: DataBrowser } = await import('./DataBrowser');
  t.mock.method(api, 'query', async () => ({ columns: [], rows: [] }));
  const properties = t.mock.method(api, 'relationProperties', async () => ({
    owner: 'APP', type: 'TABLE', status: 'VALID', objectId: 12, created: null, lastDdlTime: null,
  }));
  const connection = { id: 'browser-details', engine: 'oracle', live: true, status: 'connected' };
  const studio = { activeConnId: connection.id, accessRole: 'Viewer', connections: [connection], schemaBump: 0 } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const render = async (value: typeof studio) => act(async () =>
    root.render(<StudioSnapshot value={value}><DataBrowser table="DETAILS_TABLE" /></StudioSnapshot>));

  await render(studio);
  assert.equal(properties.mock.callCount(), 1);
  assert.ok(host.querySelector('[aria-label="Object details"]'));
  await render({ ...studio, connections: [{ ...studio.connections[0], status: 'idle' }], schemaBump: 1 });
  assert.equal(properties.mock.callCount(), 1);
  assert.equal(host.querySelector('[aria-label="Object details"]'), null);
});

test('the Table Designer refreshes the object bar after deleting optimizer statistics', async t => {
  const { default: TableDesigner } = await import('./TableDesigner');
  const table = 'DESIGNER_DETAILS';
  let estimatedRows: number | null = 17;
  let lastAnalyzed: string | null = '2026-12-01 13:00:00';
  t.mock.method(api, 'tableMeta', async () => ({
    name: table, engine: 'oracle', exists: true, columns: [], primaryKey: null, tableComment: null, indexes: [], constraints: [],
    properties: { owner: 'APP', type: 'TABLE', status: 'VALID', objectId: 12, created: null, lastDdlTime: null,
      tableStatistics: { estimatedRows, lastAnalyzed } },
  }));
  t.mock.method(api, 'tableStats', async () => ({
    table: { numRows: estimatedRows, blocks: null, avgRowLen: null, lastAnalyzed, stale: false, locked: false },
    columns: [], indexes: [],
  }));
  const action = t.mock.method(api, 'tableStatsAction', async () => {
    estimatedRows = null;
    lastAnalyzed = null;
  });
  let confirm: (() => void | Promise<void>) | undefined;
  const connection = { id: 'designer-details', engine: 'oracle', live: true, status: 'connected' };
  const studio = {
    activeConnId: connection.id, connections: [connection], accessRole: 'Developer',
    askConfirm: ({ onConfirm }: { onConfirm: typeof confirm }) => { confirm = onConfirm; },
    setTabDirty: () => {}, bumpSchema: () => {}, toast: () => {},
  } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><TableDesigner table={table} tabId="designer-details" /></StudioSnapshot>));

  const details = () => host.querySelector('[aria-label="Object details"]')!.textContent!;
  assert.match(details(), /Estimated row count17.*Last analyzed2026-12-01 1:00:00 PM/);
  const stats = [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Statistics');
  assert.ok(stats);
  await act(async () => stats.click());
  const remove = [...host.querySelectorAll('button')].find(button => button.title === 'Delete statistics');
  assert.ok(remove);
  assert.equal(remove.disabled, false);
  await act(async () => remove.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  assert.ok(confirm);
  await act(async () => { await confirm!(); });
  assert.equal(action.mock.callCount(), 1);
  assert.match(details(), /Estimated row countNo statistics.*Last analyzedNo statistics/);
});

test('the Sync Spec icon previews missing declarations and refreshes saved source and diagnostics', async t => {
  const object = 'SYNC_PKG';
  let spec = 'CREATE OR REPLACE PACKAGE SYNC_PKG AS PROCEDURE existing; END;';
  const body = 'CREATE OR REPLACE PACKAGE BODY SYNC_PKG AS PROCEDURE existing IS BEGIN NULL; END; PROCEDURE missing IS BEGIN NULL; END; END;';
  const compileCalls: string[] = [];
  let finishRefresh!: () => void;
  const refresh = new Promise<void>(resolve => { finishRefresh = resolve; });
  t.mock.method(api, 'source', async () => {
    if (compileCalls.length) await refresh;
    return {
      name: object, type: 'PACKAGE', source: spec, bodySource: body,
      properties: [{
        owner: 'APP', type: 'PACKAGE', status: 'VALID', objectId: 1, created: null, lastDdlTime: null,
        compilerDiagnostics: { errors: 0, warnings: compileCalls.length ? 1 : 0 },
      }],
    };
  });
  t.mock.method(api, 'packagePresence', async () => ({ peers: [] }));
  const query = t.mock.method(api, 'query', async (_id: string, sql: string, confirmed: boolean) => {
    assert.match(sql, /PROCEDURE existing;.*PROCEDURE missing;/s);
    if (!confirmed) return { confirmation: { body: 'Confirm replacement' } };
    spec = sql;
    return {};
  });
  t.mock.method(api, 'compile', async (_id: string, name: string, type: string, confirmed: boolean) => {
    assert.equal(name, object);
    assert.equal(confirmed, true);
    compileCalls.push(type);
    return { type, status: 'VALID', errors: [] };
  });
  let confirm: (() => void) | undefined;
  let refreshes = 0;
  const studio = {
    activeConnId: 'test', accessRole: 'Developer',
    connections: [{ id: 'test', live: true, status: 'connected', user: 'APP' }],
    setTabDirty: () => {}, toast: () => {}, bumpSchema: () => { refreshes++; },
    askConfirm: (dialog: { onConfirm: () => void }) => { confirm = dialog.onConfirm; },
  } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement('div'); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<StudioSnapshot value={studio}><ObjectEditor object={object} tabId="sync" /></StudioSnapshot>));

  const button = host.querySelector('button[aria-label="Sync Spec"]')!;
  assert.equal(button.textContent, '');
  assert.ok(button.querySelector('svg'));
  await act(async () => button.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  const dialog = host.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent!, /1 of 1 headers selected/);
  assert.match(dialog.querySelector('pre')!.textContent!, /PROCEDURE missing;/);
  assert.equal(query.mock.callCount(), 0);
  const apply = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Sync Spec')!;
  await act(async () => apply.click());
  assert.ok(confirm);
  assert.deepEqual(compileCalls, []);
  await act(async () => confirm!());

  assert.deepEqual(compileCalls, ['PACKAGE', 'PACKAGE BODY']);
  assert.equal(refreshes, 1);
  assert.equal(host.querySelector('[role="dialog"]'), dialog);
  assert.ok(button.hasAttribute('disabled'));
  await act(async () => finishRefresh());
  await new Promise<void>(resolve => browser.requestAnimationFrame(() => resolve()));
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal(browser.document.activeElement, button);
  assert.equal(host.querySelector('textarea')!.value, spec);
  assert.match(host.querySelector('[aria-label="Object details"]')!.textContent!, /Compiler warnings1/);
});
