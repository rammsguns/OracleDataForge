import assert from 'node:assert/strict';
import test from 'node:test';
import { aiHistory, conversationMarkdown, type AiTurn } from './ai';
import { AI_HISTORY_CHAR_LIMIT, aiConversations, aiPromptHistoryKey, clearAiPrompts, loadAiPrompts, rememberAiPrompt, removeAiConversation, removeAiPrompt, saveAiResponse, startAiExchange } from './aiPromptHistory';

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
  for (let i = 0; i < 12; i++) {
    const { entry } = startAiExchange(key, { ...input, question: 'x'.repeat(12000) });
    saveAiResponse(key, entry!.id, { content: 'y'.repeat(180000), state: 'complete' });
  }
  const rows = loadAiPrompts(key).entries;
  assert.ok(rows.reduce((chars, row) => chars + row.question.length + row.objectName.length + row.viewTitle.length + (row.response?.content.length ?? 0), 0) <= AI_HISTORY_CHAR_LIMIT);
  assert.ok(rows.length < 12);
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

test('conversation history groups exchanges, restores answers and strips executable actions and raw evidence', t => {
  const { data } = promptStorage(t), key = 'conversation-records';
  const input = { question: 'Explain package', action: 'document' as const, objectName: 'APP.PKG', viewTitle: 'Editor' };
  const first = startAiExchange(key, input).entry!;
  saveAiResponse(key, first.id, { content: '# Package\n\n```sql\nSELECT 1 FROM dual;\n```', state: 'complete', evidence: [{ content: 'PRIVATE EVIDENCE' }], ideActions: [{ kind: 'worksheet' }] } as never);
  const next = startAiExchange(key, { ...input, question: 'Explain exceptions' }, first.conversationId).entry!;
  saveAiResponse(key, next.id, { content: 'Partial exception explanation', state: 'incomplete' });
  const grouped = aiConversations(loadAiPrompts(key).entries);
  assert.equal(grouped.length, 1); assert.equal(grouped[0].entries.length, 2);
  assert.equal(grouped[0].turns.length, 4); assert.match(grouped[0].turns[1].content, /SELECT 1 FROM dual/);
  assert.equal(grouped[0].turns[3].state, 'incomplete');
  assert.equal(aiHistory(grouped[0].turns).length, 4);
  assert.doesNotMatch([...data.values()].join(''), /PRIVATE EVIDENCE|ideActions/);
  assert.deepEqual(Object.keys(grouped[0].turns[1]).sort(), ['content', 'id', 'role', 'state']);
  removeAiConversation(key, grouped[0].id);
  assert.deepEqual(loadAiPrompts(key).entries, []);
  saveAiResponse(key, next.id, { content: 'Late response', state: 'complete' });
  assert.equal(data.size, 0);
});

test('legacy prompts remain usable and interrupted or oversized replies reopen as partial text', t => {
  const { data } = promptStorage(t), key = 'history-upgrade';
  const input = { question: 'Old question', action: 'chat' as const, objectName: '', viewTitle: '' };
  data.set(key, JSON.stringify([{ ...input, id: 'old', createdAt: '2026-11-30T18:00:00Z' }]));
  const active = startAiExchange(key, { ...input, question: 'Current question' }).entry!;
  saveAiResponse(key, active.id, { content: 'Streaming partial', state: 'streaming' });
  const groups = aiConversations(loadAiPrompts(key).entries);
  assert.equal(groups.length, 2); assert.equal(groups[0].turns[1].state, 'cancelled');
  assert.deepEqual(aiHistory(groups[0].turns), []); assert.equal(groups[1].turns.length, 0);
  saveAiResponse(key, active.id, { content: 'x'.repeat(210000), state: 'complete' });
  const answer = aiConversations(loadAiPrompts(key).entries)[0].turns[1];
  assert.equal(answer.state, 'incomplete'); assert.match(answer.content, /Saved answer shortened/);
  assert.ok(answer.content.length <= 200000);
});

test('separate continuations survive response writes and quota recovery without reviving deleted replies', t => {
  const { storage } = promptStorage(t), key = 'parallel-conversation';
  const input = { question: 'Question', action: 'chat' as const, objectName: '', viewTitle: '' };
  const first = startAiExchange(key, input).entry!;
  const a = startAiExchange(key, { ...input, question: 'Follow up A' }, first.conversationId).entry!;
  const b = startAiExchange(key, { ...input, question: 'Follow up B' }, first.conversationId).entry!;
  const write = t.mock.method(storage, 'setItem', () => { throw new Error('quota'); });
  assert.equal(saveAiResponse(key, a.id, { content: 'Answer A', state: 'complete' }).persisted, false);
  assert.equal(loadAiPrompts(key).entries.find(row => row.id === a.id)?.response?.content, 'Answer A');
  write.mock.restore();
  assert.equal(saveAiResponse(key, b.id, { content: 'Answer B', state: 'complete' }).persisted, true);
  const group = aiConversations(loadAiPrompts(key).entries)[0];
  assert.equal(group.entries.length, 3); assert.match(group.turns.map(turn => turn.content).join('\n'), /Answer A[\s\S]*Answer B/);
  clearAiPrompts(key); saveAiResponse(key, b.id, { content: 'Late', state: 'complete' });
  assert.deepEqual(loadAiPrompts(key).entries, []);
});

test('a cross-tab deletion between reading and writing a reply cannot resurrect its conversation', t => {
  const { storage, data } = promptStorage(t), key = 'delete-during-response';
  const entry = startAiExchange(key, { question: 'Explain locks', action: 'chat', objectName: '', viewTitle: '' }).entry!;
  const setItem = storage.setItem;
  t.mock.method(storage, 'setItem', (storageKey: string, value: string) => {
    if (storageKey.includes(':reply:')) {
      // Another tab deletes the immutable question just before this reply reaches storage.
      for (const name of data.keys()) if (name.startsWith(`${key}:entry:`)) data.delete(name);
    }
    setItem(storageKey, value);
  });
  saveAiResponse(key, entry.id, { content: 'Late reply', state: 'complete' });
  assert.deepEqual(loadAiPrompts(key).entries, []);
  assert.equal(data.size, 0);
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
