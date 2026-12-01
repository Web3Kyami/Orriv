import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getConnectEntryState, getSafeWorkspaceReturnTo } from './connect-entry-state.ts';

const connected = { kind: 'connected', account: '0x000000000000000000000000000000000000000a', chainId: 9800 };

test('API stays unavailable by default, regardless of injected wallet state', () => {
  assert.deepEqual(getConnectEntryState(false, connected, { kind: 'idle' }), {
    kind: 'view', state: 'unavailable', reason: 'not-configured',
  });
});

test('maps wallet and session transitions to the existing connection states', () => {
  assert.deepEqual(getConnectEntryState(true, { kind: 'disconnected' }, { kind: 'idle' }), { kind: 'view', state: 'disconnected' });
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'signing' }), { kind: 'view', state: 'connecting' });
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'verifying' }), { kind: 'view', state: 'checking-access' });
  assert.deepEqual(getConnectEntryState(true, { kind: 'wrong-network', account: connected.account, chainId: 1, expectedChainId: 9800 }, { kind: 'idle' }), {
    kind: 'view', state: 'wrong-network', expectedChainId: 9800,
  });
});

test('does not report workspace access or hide failed cookie cleanup', () => {
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'authenticated' }), { kind: 'view', state: 'checking-access' });
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'authenticated' }, 'ready'), { kind: 'session-verified-hold' });
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'error', reason: 'stale-session-cleanup-failed' }), { kind: 'session-cleanup-failed' });
  assert.deepEqual(getConnectEntryState(true, connected, { kind: 'error', reason: 'request-failed' }), {
    kind: 'view', state: 'unavailable', reason: 'request-failed',
  });
});

test('accepts only deep links inside the freshly verified workspace', () => {
  const workspace = '0x00000000000000000000000000000000000000a1';
  assert.equal(getSafeWorkspaceReturnTo(`/app/w/${workspace}/contracts/0x00000000000000000000000000000000000000b2`, workspace),
    `/app/w/${workspace}/contracts/0x00000000000000000000000000000000000000b2`);
  for (const value of [
    'https://evil.example/app', '//evil.example/app', `/app/w/0x00000000000000000000000000000000000000b2/overview`,
    `/app/w/${workspace}/../other`, `/app/w/${workspace}/%2f%2fevil.example`, `/app/w/${workspace}/overview?next=https://evil.example`,
  ]) assert.equal(getSafeWorkspaceReturnTo(value, workspace), null);
});
