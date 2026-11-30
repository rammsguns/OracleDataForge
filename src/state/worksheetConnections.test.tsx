import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';

const browser = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'localStorage', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const { createRoot } = await import('react-dom/client');
const { StudioProvider, useStudio } = await import('./store');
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
    await act(async () => studio.openSqlWorksheet('', 'Worksheet 2'));
    const second = studio.activeTabId;
    assert.equal(studio.activeConnId, 'a');
    await act(async () => studio.setActiveConnId('b'));
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
    await act(async () => studio.setActiveTabId(second));
    assert.equal(studio.activeConnId, 'b');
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
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
    await act(async () => studio.openSqlWorksheet('SELECT 1 FROM dual', 'AI proposal', 'b'));
    assert.equal(studio.activeConnId, 'b');
    assert.equal(studio.sql, 'SELECT 1 FROM dual');
    await act(async () => studio.setActiveTabId(first));
    assert.equal(studio.activeConnId, 'a');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    api.session = originalSession;
    api.list = originalList;
  }
});
