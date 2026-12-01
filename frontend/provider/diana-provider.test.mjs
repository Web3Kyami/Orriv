import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { DianaProviderConnection } from './diana-provider.ts';

class MockProvider extends EventEmitter {
  calls = [];
  handlers = {};
  response = async () => [];
  async request(args) { this.calls.push(args); return this.response(args); }
  emitEvent(event, ...args) { this.emit(event, ...args); }
}
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('provider absence is explicit and performs no request', async () => {
  const connection = new DianaProviderConnection();
  assert.deepEqual(connection.getSnapshot(), { kind: 'unavailable' });
  await connection.connect();
  assert.deepEqual(connection.getSnapshot(), { kind: 'unavailable' });
});

test('connect requests account only on invocation and classifies Diana network', async () => {
  const provider = new MockProvider();
  provider.response = async ({ method }) => method === 'eth_requestAccounts' ? ['0x0000000000000000000000000000000000000abc'] : '0x2648';
  const connection = new DianaProviderConnection(provider);
  assert.equal(provider.calls.length, 0);
  await connection.connect();
  assert.deepEqual(provider.calls.map(call => call.method), ['eth_requestAccounts', 'eth_chainId']);
  assert.deepEqual(connection.getSnapshot(), { kind: 'connected', account: '0x0000000000000000000000000000000000000abc', chainId: 9800 });
});

test('rejected wallet request produces recoverable request-failed state', async () => {
  const provider = new MockProvider();
  provider.response = async () => { throw Object.assign(new Error('denied'), { code: 4001 }); };
  const connection = new DianaProviderConnection(provider);
  await connection.connect();
  assert.deepEqual(connection.getSnapshot(), { kind: 'error', reason: 'request-failed' });
});

test('wrong chain is represented without attempting a network switch', async () => {
  const provider = new MockProvider();
  provider.response = async ({ method }) => method === 'eth_requestAccounts' ? ['0x0000000000000000000000000000000000000abc'] : '0x1';
  const connection = new DianaProviderConnection(provider);
  await connection.connect();
  assert.deepEqual(connection.getSnapshot(), { kind: 'wrong-network', account: '0x0000000000000000000000000000000000000abc', chainId: 1, expectedChainId: 9800 });
  assert.equal(provider.calls.some(call => call.method === 'wallet_switchEthereumChain'), false);
});

test('account change invalidates pending connect result and adopts new account', async () => {
  const provider = new MockProvider();
  const accounts = deferred();
  provider.response = async ({ method }) => method === 'eth_requestAccounts' ? accounts.promise : '0x2648';
  const connection = new DianaProviderConnection(provider);
  const connecting = connection.connect();
  provider.emitEvent('accountsChanged', ['0x0000000000000000000000000000000000000def']);
  accounts.resolve(['0x0000000000000000000000000000000000000abc']);
  await connecting;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connection.getSnapshot(), { kind: 'connected', account: '0x0000000000000000000000000000000000000def', chainId: 9800 });
});

test('disconnect during chain lookup prevents stale success', async () => {
  const provider = new MockProvider();
  const chain = deferred();
  provider.response = async ({ method }) => method === 'eth_requestAccounts' ? ['0x0000000000000000000000000000000000000abc'] : chain.promise;
  const connection = new DianaProviderConnection(provider);
  const connecting = connection.connect();
  await new Promise(resolve => setImmediate(resolve));
  provider.emitEvent('disconnect');
  chain.resolve('0x2648');
  await connecting;
  assert.deepEqual(connection.getSnapshot(), { kind: 'disconnected' });
});

test('cancel invalidates stale results without wallet permission mutation', async () => {
  const provider = new MockProvider();
  const accounts = deferred();
  provider.response = () => accounts.promise;
  const connection = new DianaProviderConnection(provider);
  const connecting = connection.connect();
  connection.cancel();
  accounts.resolve(['0x0000000000000000000000000000000000000abc']);
  await connecting;
  assert.deepEqual(connection.getSnapshot(), { kind: 'disconnected' });
  assert.deepEqual(provider.calls.map(call => call.method), ['eth_requestAccounts']);
});

test('dispose removes provider subscriptions and ignores late results', async () => {
  const provider = new MockProvider();
  const connection = new DianaProviderConnection(provider);
  const initialListeners = [provider.listenerCount('accountsChanged'), provider.listenerCount('chainChanged'), provider.listenerCount('disconnect')];
  assert.deepEqual(initialListeners, [1, 1, 1]);
  connection.dispose();
  assert.deepEqual([provider.listenerCount('accountsChanged'), provider.listenerCount('chainChanged'), provider.listenerCount('disconnect')], [0, 0, 0]);
  provider.emitEvent('accountsChanged', ['0x0000000000000000000000000000000000000def']);
  assert.deepEqual(connection.getSnapshot(), { kind: 'disconnected' });
});

test('malformed account responses fail closed instead of looking disconnected or connected', async () => {
  for (const malformed of ['not-an-address', ['0xabc'], [null]]) {
    const provider = new MockProvider();
    provider.response = async () => malformed;
    const connection = new DianaProviderConnection(provider);
    await connection.connect();
    assert.deepEqual(connection.getSnapshot(), { kind: 'error', reason: 'request-failed' });
    assert.deepEqual(provider.calls.map(call => call.method), ['eth_requestAccounts']);
  }
});

test('chain change during account refresh keeps the newly observed account', async () => {
  const provider = new MockProvider();
  const pendingChain = deferred();
  let refreshStarted = false;
  provider.response = async ({ method }) => {
    if (method === 'eth_chainId') {
      if (!refreshStarted) { refreshStarted = true; return '0x2648'; }
      return pendingChain.promise;
    }
    return ['0x0000000000000000000000000000000000000abc'];
  };
  const connection = new DianaProviderConnection(provider);
  await connection.connect();
  provider.emitEvent('accountsChanged', ['0x0000000000000000000000000000000000000def']);
  assert.equal(provider.calls.at(-1).method, 'eth_chainId');
  provider.emitEvent('chainChanged', '0x1');
  pendingChain.resolve('0x2648');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connection.getSnapshot(), {
    kind: 'wrong-network',
    account: '0x0000000000000000000000000000000000000def',
    chainId: 1,
    expectedChainId: 9800,
  });
});

test('account change immediately clears previously connected identity while network is checked', async () => {
  const provider = new MockProvider();
  const pendingChain = deferred();
  let chainLookups = 0;
  provider.response = async ({ method }) => {
    if (method === 'eth_chainId') {
      chainLookups++;
      return chainLookups === 1 ? '0x2648' : pendingChain.promise;
    }
    return ['0x0000000000000000000000000000000000000abc'];
  };
  const connection = new DianaProviderConnection(provider);
  await connection.connect();
  assert.deepEqual(connection.getSnapshot(), {
    kind: 'connected', account: '0x0000000000000000000000000000000000000abc', chainId: 9800,
  });

  provider.emitEvent('accountsChanged', ['0x0000000000000000000000000000000000000def']);
  assert.deepEqual(connection.getSnapshot(), { kind: 'connecting' });
  pendingChain.resolve('0x2648');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connection.getSnapshot(), {
    kind: 'connected', account: '0x0000000000000000000000000000000000000def', chainId: 9800,
  });
});
