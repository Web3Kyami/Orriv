import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverWalletProvider, QOREX_EIP6963_RDNS } from './wallet-discovery.ts';

const provider = () => ({ request: async () => { throw new Error('discovery must not call the wallet'); } });

class DiscoveryTarget extends EventTarget {
  constructor(values = {}) {
    super();
    Object.assign(this, values);
    this.addEventListener('eip6963:requestProvider', () => this.onRequest?.());
  }

  announce(info, announcedProvider) {
    const event = new Event('eip6963:announceProvider');
    Object.defineProperty(event, 'detail', { value: { info, provider: announcedProvider } });
    this.dispatchEvent(event);
  }
}

test('selects the provider announced under the QoreX reverse DNS identity', async () => {
  const qorex = provider();
  const target = new DiscoveryTarget({ ethereum: provider() });
  target.onRequest = () => target.announce({ rdns: QOREX_EIP6963_RDNS }, qorex);
  assert.equal(await discoverWalletProvider(target, { timeoutMs: 50 }), qorex);
});

test('ignores spoofed names and malformed announcements before falling back', async () => {
  const generic = provider();
  const target = new DiscoveryTarget({ ethereum: generic });
  target.onRequest = () => {
    target.announce({ rdns: 'network.not-qore.qorex' }, provider());
    target.announce({ rdns: QOREX_EIP6963_RDNS }, {});
  };
  assert.equal(await discoverWalletProvider(target, { timeoutMs: 1 }), generic);
});

test('prefers the direct QoreX EVM provider over generic window.ethereum', async () => {
  const qorex = provider();
  const target = new DiscoveryTarget({ ethereum: provider(), qorex: { evm: qorex } });
  assert.equal(await discoverWalletProvider(target, { timeoutMs: 1 }), qorex);
});

test('returns null when no valid provider is available', async () => {
  const target = new DiscoveryTarget({ ethereum: { request: true }, qorex: { provider: null } });
  assert.equal(await discoverWalletProvider(target, { timeoutMs: 1 }), null);
});

test('aborts pending discovery without connecting a wallet', async () => {
  const target = new DiscoveryTarget();
  const controller = new AbortController();
  const result = discoverWalletProvider(target, { timeoutMs: 100, signal: controller.signal });
  controller.abort();
  assert.equal(await result, null);
});
