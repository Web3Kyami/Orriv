import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createConnectSession, requestConnectSession } from './connect-session.ts';

class Wallet extends EventEmitter {
  calls = [];
  async request({ method }) {
    this.calls.push(method);
    if (method === 'eth_requestAccounts') return ['0x000000000000000000000000000000000000000a'];
    if (method === 'eth_chainId') return '0x2648';
    if (method === 'personal_sign') return '0x1234';
    throw new Error('Unexpected wallet request');
  }
}

test('ConnectEntry composition fails closed before signing when session API is absent', async () => {
  const wallet = new Wallet();
  const requests = [];
  const runtime = createConnectSession(wallet, () => 'https://orriv.example', async (url, init) => {
    requests.push({ path: new URL(String(url)).pathname, init });
    return new Response('Not found', { status: 404 });
  });

  assert.deepEqual(await requestConnectSession(runtime), { kind: 'session-unavailable' });
  assert.deepEqual(wallet.calls, ['eth_requestAccounts', 'eth_chainId']);
  assert.deepEqual(requests.map(request => request.path), ['/session/challenge']);
  assert.equal(runtime.session.getSnapshot().kind, 'error');
  assert.equal(runtime.connection.getSnapshot().kind, 'connected');
  await runtime.dispose();
});

test('verified identity is held until the protected workspace read matches it', async () => {
  const wallet = new Wallet();
  const address = '0x000000000000000000000000000000000000000a';
  const requests = [];
  const runtime = createConnectSession(wallet, () => 'https://orriv.example', async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === '/session/challenge') return new Response(JSON.stringify({ challengeId: 'c1', message: 'Orriv identity proof' }), { status: 200 });
    if (path === '/session/verify') return new Response(JSON.stringify({ expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
    if (path === '/workspace/read') return new Response(JSON.stringify({ identity: { address, workspaceId: '0x00000000000000000000000000000000000000a1', chainId: 9800 }, snapshot: {} }), { status: 200 });
    if (path === '/session/logout') return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });

  assert.deepEqual(await requestConnectSession(runtime), {
    kind: 'ready', account: address, chainId: 9800, workspaceId: '0x00000000000000000000000000000000000000a1',
  });
  assert.deepEqual(requests, ['/session/challenge', '/session/verify', '/workspace/read']);
  assert.deepEqual(wallet.calls, ['eth_requestAccounts', 'eth_chainId', 'personal_sign']);
  assert.equal(runtime.session.getSnapshot().kind, 'authenticated');
  await runtime.dispose();
  assert.equal(runtime.session.getSnapshot().kind, 'idle');
  assert.deepEqual(requests, ['/session/challenge', '/session/verify', '/workspace/read', '/session/logout']);
});

test('workspace identity mismatch revokes the just-established session', async () => {
  const wallet = new Wallet();
  const requests = [];
  const runtime = createConnectSession(wallet, () => 'https://orriv.example', async url => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === '/session/challenge') return new Response(JSON.stringify({ challengeId: 'c1', message: 'Orriv identity proof' }), { status: 200 });
    if (path === '/session/verify') return new Response(JSON.stringify({ expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
    if (path === '/workspace/read') return new Response(JSON.stringify({ identity: { address: '0x00000000000000000000000000000000000000b2', workspaceId: '0x00000000000000000000000000000000000000a1', chainId: 9800 }, snapshot: {} }), { status: 200 });
    if (path === '/session/logout') return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });

  assert.deepEqual(await requestConnectSession(runtime), { kind: 'workspace-unavailable' });
  assert.deepEqual(requests, ['/session/challenge', '/session/verify', '/workspace/read', '/session/logout']);
  assert.equal(runtime.session.getSnapshot().kind, 'idle');
  await runtime.dispose();
});

test('unmount disposal waits for pending verification and clears its possible cookie', async () => {
  const wallet = new Wallet();
  let resolveVerify;
  const requests = [];
  const runtime = createConnectSession(wallet, () => 'https://orriv.example', async url => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === '/session/challenge') return new Response(JSON.stringify({ challengeId: 'c1', message: 'Orriv identity proof' }), { status: 200 });
    if (path === '/session/verify') return new Promise(resolve => { resolveVerify = resolve; });
    if (path === '/session/logout') return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });

  const connecting = requestConnectSession(runtime);
  for (let count = 0; count < 20 && !resolveVerify; count++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveVerify, 'function');
  const disposing = runtime.dispose();
  resolveVerify(new Response(JSON.stringify({ expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 }));
  assert.deepEqual(await connecting, { kind: 'session-unavailable' });
  await disposing;
  assert.deepEqual(requests, ['/session/challenge', '/session/verify', '/session/logout']);
});
