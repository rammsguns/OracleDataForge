import assert from 'node:assert/strict';
import test from 'node:test';
import { AI_IDE_FEATURES, aiSnapshot, canOpenAiFeature, validAiIdeAction } from './aiWorkspace.ts';

test('every database workspace feature has AI metadata and role-safe navigation', () => {
  assert.equal(AI_IDE_FEATURES.length, 19);
  for (const feature of AI_IDE_FEATURES) {
    assert.equal(canOpenAiFeature(feature.kind, 'Administrator'), true);
    assert.equal(canOpenAiFeature(feature.kind, 'Developer'), true);
    assert.equal(canOpenAiFeature(feature.kind, 'Unknown'), false);
    assert.equal(canOpenAiFeature(feature.kind, 'Analyst'), feature.kind === 'data');
    assert.equal(validAiIdeAction({ kind: feature.kind, title: feature.title, ...(feature.object ? { payload: 'EMP' } : {}) }, 'Developer'), true);
  }
  assert.equal(validAiIdeAction({ kind: 'object', title: 'Object editor', payload: 'owned-object:{"connId":"other"}' }, 'Developer'), false);
  assert.equal(validAiIdeAction({ kind: 'object', title: 'Object editor' }, 'Developer'), false);
  for (const payload of ['HR.EMP', '"EMP"', 'EMP;DELETE', 'owned-object:{}']) assert.equal(validAiIdeAction({ kind: 'data', title: 'Table data', payload }, 'Developer'), false);
  assert.equal(validAiIdeAction({ kind: 'sessions', title: 'Sessions' }, 'Viewer'), false);
  assert.equal(validAiIdeAction({ kind: 'perf', title: '<img>' }, 'Developer'), false);
});

test('view snapshots redact secret fields, preserve valid JSON and mark all clipping', () => {
  const data = { selection: { sid: 12, serial: 34 }, password: 'private-password', apiKey: 'private-key', nested: { walletPassword: 'wallet-secret', accessToken: 'access-private', refreshToken: 'refresh-private', sessionToken: 'session-private', ID_TOKEN: 'id-private', privateKey: 'pem-private', credential: { value: 'credential-private' }, client_key: 'client-private', signingKey: 'signing-private', encryptionKey: 'encryption-private', passphrase: 'passphrase-private' }, details: 'é"\\\n'.repeat(20000) };
  assert.doesNotMatch(aiSnapshot({ nested: data.nested }), /access-private|refresh-private|session-private|id-private|wallet-secret|pem-private|credential-private|client-private|signing-private|encryption-private|passphrase-private/);
  const snapshot = aiSnapshot(data, 2000);
  assert.ok(snapshot.length <= 2000); assert.equal(JSON.parse(snapshot).truncated, true);
  assert.doesNotMatch(snapshot, /private-password|private-key|wallet-secret/);
  assert.match(snapshot, /Partial view snapshot/); assert.match(snapshot, /selection/);
  const circular: { value: bigint; self?: unknown } = { value: 32n }; circular.self = circular;
  assert.deepEqual(JSON.parse(aiSnapshot(circular)), { value: '32', self: '[repeated reference]' });
});
