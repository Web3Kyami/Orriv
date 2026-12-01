import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SessionClient } from './session-client.ts';
import { DianaProviderConnection } from './diana-provider.ts';

const ACCOUNT_A = '0x000000000000000000000000000000000000000a';
const ACCOUNT_B = '0x000000000000000000000000000000000000000b';
class FakeConnection extends EventEmitter {
  expectedChainId = 9800;
  state = { kind: 'connected', account: ACCOUNT_A, chainId: 9800 };
  getSnapshot() { return this.state; }
  subscribe(listener) { this.on('change', listener); return () => this.off('change', listener); }
  update(state) { this.state = state; this.emit('change', state); }
}
class FakeProvider {
  calls = [];
  response = async () => '0x1234';
  async request(args) { this.calls.push(args); return this.response(args); }
}
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function setup(overrides = {}) {
  const connection = overrides.connection ?? new FakeConnection();
  const provider = overrides.provider ?? new FakeProvider();
  const calls = [];
  const transport = {
    challenge: async address => { calls.push(['challenge', address]); return { challengeId: 'challenge-1', message: 'Orriv identity challenge' }; },
    verify: async (id, signature) => { calls.push(['verify', id, signature]); return { authenticated: true }; },
    logout: async () => { calls.push(['logout']); },
    ...overrides.transport,
  };
  let origin = 'https://orriv.example';
  const client = new SessionClient({ connection, provider, transport, getOrigin: overrides.getOrigin ?? (() => origin) });
  return { client, connection, provider, transport, calls, changeOrigin: value => { origin = value; } };
}

test('wallet connection alone is not a server session; explicit challenge verification is required', async () => {
  const x = setup();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'idle' });
  await x.client.beginSession();
  assert.deepEqual(x.provider.calls, [{ method: 'personal_sign', params: ['Orriv identity challenge', ACCOUNT_A] }]);
  assert.deepEqual(x.calls, [['challenge', ACCOUNT_A], ['verify', 'challenge-1', '0x1234']]);
  assert.deepEqual(x.client.getSnapshot(), { kind: 'authenticated' });
});

test('wallet refusal is reported without server verification', async () => {
  const provider = new FakeProvider();
  provider.response = async () => { throw Object.assign(new Error('User rejected'), { code: 4001 }); };
  const x = setup({ provider });
  await x.client.beginSession();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'error', reason: 'wallet-rejected' });
  assert.deepEqual(x.calls, [['challenge', ACCOUNT_A]]);
});

test('account change while challenge is pending prevents signing or verification', async () => {
  const challenge = deferred();
  const x = setup({ transport: { challenge: () => challenge.promise } });
  const pending = x.client.beginSession();
  x.connection.update({ kind: 'connected', account: ACCOUNT_B, chainId: 9800 });
  challenge.resolve({ challengeId: 'challenge-1', message: 'Orriv identity challenge' });
  await pending;
  assert.deepEqual(x.provider.calls, []);
  assert.equal(x.calls.some(call => call[0] === 'verify'), false);
  assert.deepEqual(x.client.getSnapshot(), { kind: 'error', reason: 'provider-changed' });
});

test('network change during verify ignores stale success and attempts server logout compensation', async () => {
  const verification = deferred();
  const x = setup({ transport: { verify: () => verification.promise } });
  const pending = x.client.beginSession();
  await new Promise(resolve => setImmediate(resolve));
  x.connection.update({ kind: 'wrong-network', account: ACCOUNT_A, chainId: 1, expectedChainId: 9800 });
  verification.resolve({ authenticated: true });
  await pending;
  assert.deepEqual(x.client.getSnapshot(), { kind: 'logging-out' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(x.client.getSnapshot(), { kind: 'idle' });
  assert.equal(x.calls.some(call => call[0] === 'logout'), true);
});

test('origin change during verification ignores response and attempts logout compensation', async () => {
  const verification = deferred();
  const x = setup({ transport: { verify: () => verification.promise } });
  const pending = x.client.beginSession();
  await new Promise(resolve => setImmediate(resolve));
  x.changeOrigin('https://other.example');
  verification.resolve({ authenticated: true });
  await pending;
  assert.deepEqual(x.client.getSnapshot(), { kind: 'error', reason: 'origin-changed' });
  assert.equal(x.calls.some(call => call[0] === 'logout'), true);
});

test('cancel during verify never exposes stale success and calls logout compensation', async () => {
  const verification = deferred();
  const x = setup({ transport: { verify: () => verification.promise } });
  const pending = x.client.beginSession();
  await new Promise(resolve => setImmediate(resolve));
  x.client.cancel();
  verification.resolve({ authenticated: true });
  await pending;
  await x.client.logout();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'idle' });
  assert.equal(x.calls.some(call => call[0] === 'logout'), true);
});

test('failed stale-session logout is surfaced without claiming cleanup', async () => {
  const verification = deferred();
  const x = setup({ transport: { verify: () => verification.promise, logout: async () => { throw new Error('offline'); } } });
  const pending = x.client.beginSession();
  await new Promise(resolve => setImmediate(resolve));
  x.client.cancel();
  verification.resolve({ authenticated: true });
  await pending;
  await x.client.logout();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'error', reason: 'stale-session-cleanup-failed' });
});

test('account change after authentication immediately clears claim and revokes server session', async () => {
  const x = setup();
  await x.client.beginSession();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'authenticated' });
  x.connection.update({ kind: 'connected', account: ACCOUNT_B, chainId: 9800 });
  assert.deepEqual(x.client.getSnapshot(), { kind: 'logging-out' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(x.client.getSnapshot(), { kind: 'idle' });
  assert.equal(x.calls.filter(call => call[0] === 'logout').length, 1);
});

test('cancel after authentication does not claim revocation until single-flight logout succeeds', async () => {
  const pendingLogout = deferred();
  const x = setup({ transport: { logout: () => { x.calls.push(['logout']); return pendingLogout.promise; } } });
  await x.client.beginSession();
  x.client.cancel();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'logging-out' });
  const firstLogout = x.client.logout();
  const secondLogout = x.client.logout();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.calls.filter(call => call[0] === 'logout').length, 1);
  pendingLogout.resolve();
  await Promise.all([firstLogout, secondLogout]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(x.client.getSnapshot(), { kind: 'idle' });
});

test('logout failure after authentication remains an explicit unresolved cleanup state', async () => {
  const x = setup({ transport: { logout: async () => { throw new Error('offline'); } } });
  await x.client.beginSession();
  await x.client.logout();
  assert.deepEqual(x.client.getSnapshot(), { kind: 'error', reason: 'stale-session-cleanup-failed' });
});

test('real provider account event waits for in-flight verification before cookie cleanup', async () => {
  const wallet = new EventEmitter();
  wallet.request = async ({ method }) => {
    if (method === 'personal_sign') return '0x1234';
    if (method === 'eth_requestAccounts') return [ACCOUNT_A];
    if (method === 'eth_chainId') return '0x2648';
    throw new Error(`Unexpected request: ${method}`);
  };
  const connection = new DianaProviderConnection(wallet);
  await connection.connect();
  const verification = deferred();
  const order = [];
  const transport = {
    challenge: async () => ({ challengeId: 'challenge-1', message: 'Orriv identity challenge' }),
    verify: async () => { order.push('verify-start'); return verification.promise; },
    logout: async () => { order.push('logout'); },
  };
  const client = new SessionClient({ connection, provider: wallet, transport, getOrigin: () => 'https://orriv.example' });

  const pending = client.beginSession();
  await new Promise(resolve => setImmediate(resolve));
  wallet.emit('accountsChanged', [ACCOUNT_B]);
  assert.deepEqual(client.getSnapshot(), { kind: 'logging-out' });
  assert.deepEqual(order, ['verify-start']);

  verification.resolve({ authenticated: true });
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['verify-start', 'logout']);
  assert.deepEqual(client.getSnapshot(), { kind: 'idle' });

  client.dispose();
  connection.dispose();
});
