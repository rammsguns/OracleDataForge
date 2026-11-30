import assert from 'node:assert/strict';
import test from 'node:test';
import { aiHistory, conversationMarkdown, type AiTurn } from './ai';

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
