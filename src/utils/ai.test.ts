import assert from 'node:assert/strict';
import test from 'node:test';
import { aiHistory, conversationMarkdown, type AiTurn } from './ai';
import { aiPromptHistoryKey, clearAiPrompts, loadAiPrompts, rememberAiPrompt, removeAiPrompt } from './aiPromptHistory';

function promptStorage(t: import('node:test').TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  const storage = { get length() { return data.size; }, key: (index: number) => [...data.keys()][index] ?? null, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  return { storage, data };
}

test('prompt archive separates accounts and waits for authenticated session identity', () => {
  const session = { role: 'Developer' as const, email: 'A@EXAMPLE.COM', name: 'A', accountsConfigured: true };
  assert.equal(aiPromptHistoryKey(null), null);
  assert.equal(aiPromptHistoryKey(session), aiPromptHistoryKey({ ...session, email: 'a@example.com', role: 'Viewer' }));
  assert.notEqual(aiPromptHistoryKey(session), aiPromptHistoryKey({ ...session, email: 'b@example.com' }));
  assert.notEqual(aiPromptHistoryKey(session), aiPromptHistoryKey({ ...session, email: null }));
});

test('prompt archive persists exact questions, bounds storage and excludes attachment fields', t => {
  const { data } = promptStorage(t);
  const key = 'bounded-prompts';
  const input = { question: 'Review package\nincluding exceptions', action: 'plsql' as const, objectName: 'APP.PKG', viewTitle: 'Object editor', source: 'PRIVATE SOURCE', snapshot: 'PRIVATE SNAPSHOT', answer: 'PRIVATE ANSWER' };
  rememberAiPrompt(key, input);
  assert.equal(loadAiPrompts(key).entries[0].question, input.question);
  assert.doesNotMatch([...data.values()].join(''), /PRIVATE/);
  for (let i = 0; i < 105; i++) rememberAiPrompt(key, { ...input, question: `Question ${i}` });
  assert.equal(loadAiPrompts(key).entries.length, 100);
  assert.equal(data.size, 100);
  assert.equal(loadAiPrompts(key).entries[0].question, 'Question 104');
  for (let i = 0; i < 30; i++) rememberAiPrompt(key, { ...input, question: 'x'.repeat(12000) });
  assert.ok(loadAiPrompts(key).entries.length <= 20);
});

test('prompt archive rejects corrupt, duplicate and unsupported stored records', t => {
  const { data, storage } = promptStorage(t);
  const key = 'corrupt-prompts';
  data.set(key, '{broken json');
  assert.deepEqual(loadAiPrompts(key).entries, []);
  assert.equal(loadAiPrompts(key).persisted, true);
  const entry = { id: 'one', createdAt: '2026-11-30T18:00:00Z', action: 'chat', question: 'Hello', objectName: '', viewTitle: '' };
  data.set(key, JSON.stringify([null, { ...entry, action: 'execute' }, { ...entry, question: 'x'.repeat(12001) }, entry, entry]));
  assert.deepEqual(loadAiPrompts(key).entries, [entry]);
  clearAiPrompts(key);
  assert.equal(data.has(key), false);
  t.mock.method(storage, 'getItem', () => { throw new Error('storage blocked'); });
  assert.equal(loadAiPrompts(key).persisted, false);
});

test('quota failures retain unsaved additions and deletions in memory until storage recovers', t => {
  const { storage, data } = promptStorage(t);
  const key = 'quota-prompts';
  const input = { question: 'First', action: 'chat' as const, objectName: '', viewTitle: '' };
  rememberAiPrompt(key, input);
  const stored = [...data.entries()];
  const write = t.mock.method(storage, 'setItem', () => { throw new Error('quota exceeded'); });
  assert.equal(rememberAiPrompt(key, { ...input, question: 'Second' }).persisted, false);
  assert.deepEqual([...data.entries()], stored);
  assert.deepEqual(loadAiPrompts(key).entries.map(entry => entry.question), ['Second', 'First']);
  write.mock.restore();
  rememberAiPrompt(key, { ...input, question: 'Third' });
  assert.equal(loadAiPrompts(key).persisted, true);
  assert.deepEqual(loadAiPrompts(key).entries.map(entry => entry.question), ['Third', 'Second', 'First']);
  const remove = t.mock.method(storage, 'removeItem', () => { throw new Error('storage blocked'); });
  assert.equal(clearAiPrompts(key).persisted, false);
  assert.deepEqual(loadAiPrompts(key).entries, []);
  remove.mock.restore();
  clearAiPrompts(key);
  assert.equal(data.size, 0);
});

test('overlapping prompt saves retain both records and deleting one preserves the other', t => {
  const { storage, data } = promptStorage(t);
  const key = 'overlapping-prompts', input = { action: 'chat' as const, objectName: '', viewTitle: '' };
  const setItem = storage.setItem;
  let overlap = false;
  t.mock.method(storage, 'setItem', (storageKey: string, value: string) => {
    if (!overlap) { overlap = true; rememberAiPrompt(key, { ...input, question: 'From another tab' }); }
    setItem(storageKey, value);
  });
  rememberAiPrompt(key, { ...input, question: 'From this tab' });
  const entries = loadAiPrompts(key).entries;
  assert.deepEqual(entries.map(entry => entry.question).sort(), ['From another tab', 'From this tab']);
  assert.equal(data.size, 2);
  removeAiPrompt(key, entries[0].id);
  assert.deepEqual(loadAiPrompts(key).entries.map(entry => entry.id), [entries[1].id]);
});

test('AI followups retain complete pairs and omit partial/cancelled/error answers', () => {
  const turns: AiTurn[] = [
    { id: '1', role: 'user', content: 'Explain P' }, { id: '2', role: 'assistant', content: 'Complete', state: 'complete' },
    { id: '3', role: 'user', content: 'Broken request' }, { id: '4', role: 'assistant', content: 'Partial', state: 'cancelled' },
  ];
  assert.deepEqual(aiHistory(turns), [{ role: 'user', content: 'Explain P' }, { role: 'assistant', content: 'Complete' }]);
});

test('conversation export preserves code and explicitly labels incomplete answers', () => {
  const result = conversationMarkdown([{ id: '1', role: 'assistant', state: 'incomplete', content: '```sql\nSELECT 1 FROM dual;\n```' }], 'Database A');
  assert.match(result, /Target: Database A/); assert.match(result, /Strata Local \(incomplete\)/); assert.match(result, /SELECT 1 FROM dual;/);
});

test('token-limited responses remain explicitly incomplete when continuing a conversation', () => {
  const result = aiHistory([{ id: 'q', role: 'user', content: 'Document APP.PKG' }, { id: 'a', role: 'assistant', content: 'First half', state: 'incomplete' }]);
  assert.equal(result[0].content, 'Document APP.PKG');
  assert.match(result[1].content, /INCOMPLETE/);
  assert.match(result[1].content, /First half/);
});
