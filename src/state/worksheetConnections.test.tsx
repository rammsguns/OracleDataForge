import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { EMPTY_WORKSHEET_FIND, type WorksheetFindState } from '../utils/worksheetMarks';

const browser = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'localStorage', 'sessionStorage', 'ResizeObserver'] as const) {
  Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const { createRoot } = await import('react-dom/client');
const { StudioProvider, StudioSnapshot, useStudio } = await import('./store');
const { default: SqlWorksheet } = await import('../components/SqlWorksheet');
const { api } = await import('../utils/api');
after(async () => { await browser.happyDOM.close(); });

test('worksheets inherit, independently select, restore and persist their connections', async () => {
  const connections = ['a', 'b'].map(id => ({ id, name: id, live: true, readOnly: false, engine: 'oracle' as const, host: 'localhost', port: 1521, user: id, database: 'test', color: '#000' }));
  localStorage.setItem('dataforge-connections', JSON.stringify(connections));
  const originalSession = api.session;
  const originalList = api.list;
  api.session = async () => ({ role: 'Developer' } as Awaited<ReturnType<typeof api.session>>);
  api.list = async () => ({ connections } as Awaited<ReturnType<typeof api.list>>);
  let studio!: ReturnType<typeof useStudio>;
  function Probe() { studio = useStudio(); return null; }
  const host = browser.document.createElement('div');
  browser.document.body.append(host);
  let root = createRoot(host as unknown as HTMLElement);
  const mount = () => act(async () => { root.render(<StudioProvider><Probe /></StudioProvider>); });
  try {
    await mount();
    const first = studio.activeTabId;
    assert.equal(studio.activeConnId, 'a');
    await act(async () => studio.openTab('object', 'ORDERS', 'ORDERS', undefined, 'TABLE'));
    const table = studio.activeTabId;
    await act(async () => studio.openTab('object', 'ORDERS (Index)', 'ORDERS', undefined, 'INDEX'));
    const index = studio.activeTabId;
    assert.notEqual(index, table);
    assert.deepEqual(studio.tabs.filter(tab => tab.payload === 'ORDERS').map(tab => tab.objectType), ['TABLE', 'INDEX']);
    await act(async () => studio.openTab('object', 'ORDERS (Table)', 'ORDERS', undefined, 'TABLE'));
    assert.equal(studio.activeTabId, table);
    await act(async () => studio.closeTab(table));
    await act(async () => studio.closeTab(index));
    await act(async () => studio.setActiveTabId(first));
    const firstFind: WorksheetFindState = { query: 'customer', color: 'Pink', marks: [{ text: 'customer', mode: 'word', color: 'Green' }] };
    await act(async () => studio.setWorksheetFind(firstFind));
    await act(async () => studio.openSqlWorksheet('', 'Worksheet 2', undefined, 'worksheet.sql'));
    const second = studio.activeTabId;
    assert.equal(studio.activeConnId, 'a');
    assert.deepEqual(studio.worksheetFind, EMPTY_WORKSHEET_FIND);
    const secondFind: WorksheetFindState = { query: 'sales', color: 'Blue', marks: [] };
    await act(async () => studio.setWorksheetFind(secondFind));
    await act(async () => studio.setActiveConnId('b'));
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
    assert.deepEqual(studio.worksheetFind, firstFind);
    await act(async () => studio.openTab('object', 'JOBS (Package)', 'JOBS', { member: 'Run' }, 'PACKAGE', 'a'));
    const jobsA = studio.activeTabId;
    assert.equal(studio.activeConnId, 'b');
    assert.equal(studio.tabs.find(tab => tab.id === jobsA)?.connectionId, 'a');
    await act(async () => studio.openTab('object', 'JOBS (Package)', 'JOBS', undefined, 'PACKAGE', 'b'));
    const jobsB = studio.activeTabId;
    assert.notEqual(jobsA, jobsB);
    await act(async () => studio.openTab('object', 'JOBS (Package)', 'JOBS', undefined, 'PACKAGE', 'a'));
    assert.equal(studio.activeTabId, jobsA);
    await act(async () => studio.closeTab(jobsA));
    await act(async () => studio.closeTab(jobsB));
    await act(async () => studio.openTab('run', 'JOBS (Run)', 'JOBS', undefined, undefined, 'a'));
    const runA = studio.activeTabId;
    assert.equal(studio.tabs.find(tab => tab.id === runA)?.connectionId, 'a');
    await act(async () => studio.openTab('run', 'JOBS (Run)', 'JOBS', undefined, undefined, 'b'));
    const runB = studio.activeTabId;
    assert.notEqual(runA, runB);
    await act(async () => studio.openTab('run', 'JOBS (Run)', 'JOBS', undefined, undefined, 'a'));
    assert.equal(studio.activeTabId, runA);
    await act(async () => studio.closeTab(runA));
    await act(async () => studio.closeTab(runB));
    await act(async () => studio.setActiveTabId(second));
    assert.equal(studio.activeConnId, 'b');
    assert.deepEqual(studio.worksheetFind, secondFind);
    await act(async () => studio.openTab('worksheet', 'Worksheet 3', 'unique'));
    assert.equal(studio.activeConnId, 'b');
    await act(async () => studio.setActiveConnId('a'));
    await act(async () => studio.closeTab(studio.activeTabId));
    assert.equal(studio.activeTabId, second);
    assert.equal(studio.activeConnId, 'b');

    await act(async () => { browser.dispatchEvent(new browser.Event('pagehide')); });
    await act(async () => root.unmount());
    root = createRoot(host as unknown as HTMLElement);
    await mount();
    assert.equal(studio.activeTabId, second);
    assert.equal(studio.activeConnId, 'b');
    assert.equal(studio.tabs.find(tab => tab.id === second)?.worksheetFileName, 'worksheet.sql');
    assert.deepEqual(studio.worksheetFind, EMPTY_WORKSHEET_FIND);
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
    await act(async () => studio.openSqlWorksheet('SELECT 1 FROM dual', 'AI proposal', 'b'));
    assert.equal(studio.activeConnId, 'b');
    assert.equal(studio.sql, 'SELECT 1 FROM dual');
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
    for (const tab of studio.tabs.filter(tab => tab.id !== first)) await act(async () => studio.closeTab(tab.id));
    await act(async () => studio.setWorksheetFind(firstFind));
    await act(async () => studio.closeTab(first));
    assert.deepEqual(studio.worksheetFind, EMPTY_WORKSHEET_FIND);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    api.session = originalSession;
    api.list = originalList;
  }
});

test('query result font controls open above the bottom edge and fit within the viewport', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const viewport = browser.document.documentElement;
  Object.defineProperty(viewport, 'clientWidth', { value: 640, configurable: true });
  Object.defineProperty(viewport, 'clientHeight', { value: 480, configurable: true });
  const originalPopover = Object.getOwnPropertyDescriptor(browser.HTMLElement.prototype, 'showPopover');
  let opened: HTMLElement | undefined;
  Object.defineProperty(browser.HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value(this: HTMLElement) {
      opened = this;
      this.getBoundingClientRect = () => new browser.DOMRect(0, 0, 108, 32) as unknown as DOMRect;
    },
  });
  const studio = {
    connections: [], tabs: [], sql: 'SELECT 1 FROM dual', worksheetMenuFontSize: 8,
    worksheetFind: EMPTY_WORKSHEET_FIND, setWorksheetFind: () => {},
    result: { columns: ['VALUE'], rows: [[1]], statement: 'SELECT 1 FROM dual', durationMs: 1, rowsReturned: 1 },
  } as unknown as ReturnType<typeof useStudio>;
  try {
    await act(async () => root.render(<StudioSnapshot value={studio}><SqlWorksheet /></StudioSnapshot>));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Query Result font size"]')!;
    trigger.parentElement!.getBoundingClientRect = () => new browser.DOMRect(605, 448, 24, 22) as unknown as DOMRect;
    await act(async () => trigger.click());
    assert.ok(opened);
    assert.equal(opened.getAttribute('popover'), 'manual');
    assert.equal(opened.style.left, '528px');
    assert.equal(opened.style.top, '412px');
    const increase = host.querySelector<HTMLButtonElement>('button[aria-label="Increase query result font size"]')!;
    await act(async () => increase.click());
    assert.equal(trigger.title, 'Query Result font size (13 px)');
    assert.equal(host.querySelector('[role="tab"]')?.parentElement?.parentElement?.style.getPropertyValue('--app-font-scale'), String(13 / 12));
    await act(async () => browser.document.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })));
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(browser.document.activeElement, trigger);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem('dataforge-query-result-font-size');
    Reflect.deleteProperty(viewport, 'clientWidth');
    Reflect.deleteProperty(viewport, 'clientHeight');
    if (originalPopover) Object.defineProperty(browser.HTMLElement.prototype, 'showPopover', originalPopover);
    else Reflect.deleteProperty(browser.HTMLElement.prototype, 'showPopover');
  }
});
