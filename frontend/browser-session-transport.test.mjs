import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserSessionTransport } from './browser-session-transport.ts';

function response(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(routes) {
  const calls = [];
  const transport = new BrowserSessionTransport(async (url, init) => {
    calls.push({ url: String(url), init });
    const route = routes[new URL(String(url)).pathname];
    return typeof route === 'function' ? route() : route;
  }, () => 'https://orriv.example');
  return { transport, calls };
}

test('maps the server cookie verification response to authenticated session state', async () => {
  const x = setup({
    '/session/challenge': response({ challengeId: 'c1', message: 'Orriv session identity proof', expiresAt: '2030-01-01T00:00:00.000Z' }),
    '/session/verify': response({ expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    '/session/logout': response(null, 204),
  });

  assert.deepEqual(await x.transport.challenge('0xabc'), { challengeId: 'c1', message: 'Orriv session identity proof' });
  assert.deepEqual(await x.transport.verify('c1', '0x1234'), { authenticated: true });
  await x.transport.logout();
  assert.deepEqual(x.calls.map(call => new URL(call.url).pathname), ['/session/challenge', '/session/verify', '/session/logout']);
  assert.ok(x.calls.every(call => call.init.credentials === 'same-origin' && call.init.cache === 'no-store'));
});

test('rejects malformed or expired challenge verification responses', async () => {
  for (const body of [null, {}, { expiresAt: 'not-a-date' }, { expiresAt: new Date(Date.now() - 1).toISOString() }]) {
    const x = setup({ '/session/verify': response(body) });
    await assert.rejects(x.transport.verify('c1', '0x1234'));
  }
});

test('rejects unsuccessful server responses without exposing server error text', async () => {
  const x = setup({ '/session/challenge': response({ message: 'private internals' }, 503) });
  await assert.rejects(x.transport.challenge('0xabc'), error => error.message === 'Session request failed');
});

test('binds the browser fetch receiver when using the default transport', async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = function (input, init) {
    assert.equal(this, globalThis);
    called = true;
    assert.equal(new URL(String(input)).pathname, '/session/challenge');
    assert.equal(init.method, 'POST');
    return Promise.resolve(response({ challengeId: 'c1', message: 'Orriv session identity proof' }));
  };
  try {
    const transport = new BrowserSessionTransport(undefined, () => 'https://orriv.example');
    assert.deepEqual(await transport.challenge('0xabc'), { challengeId: 'c1', message: 'Orriv session identity proof' });
    assert.equal(called, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('workspace read requires a scoped identity and actual snapshot', async () => {
  const address = '0x000000000000000000000000000000000000000a';
  const workspaceId = '0x00000000000000000000000000000000000000a1';
  const x = setup({ '/workspace/read': response({ identity: { address, workspaceId, chainId: 9800 }, snapshot: { policy: {} } }) });
  assert.deepEqual(await x.transport.readWorkspace(address), { address, workspaceId, chainId: 9800 });

  for (const body of [
    { identity: { address, workspaceId, chainId: 9800 } },
    { identity: { address: '0x00000000000000000000000000000000000000b2', workspaceId, chainId: 9800 }, snapshot: {} },
    { identity: { address, workspaceId, chainId: 1 }, snapshot: {} },
  ]) {
    const invalid = setup({ '/workspace/read': response(body) });
    await assert.rejects(invalid.transport.readWorkspace(address));
  }
});
