import type { Eip1193Provider } from "./diana-provider.ts";

export const QOREX_EIP6963_RDNS = "network.qore.qorex";
const EIP6963_ANNOUNCE = "eip6963:announceProvider";
const EIP6963_REQUEST = "eip6963:requestProvider";

type ProviderLike = { request?: unknown };

export interface WalletDiscoveryTarget extends EventTarget {
  ethereum?: unknown;
  qorex?: { provider?: unknown; evm?: unknown };
}

function asProvider(value: unknown): Eip1193Provider | null {
  if (typeof value !== "object" || value === null || !("request" in value)
    || typeof (value as ProviderLike).request !== "function") return null;
  return value as Eip1193Provider;
}

/**
 * Selects QoreX by its EIP-6963 identity before falling back to the documented
 * QoreX EVM object or a generic injected EIP-1193 provider. Discovery itself
 * never requests accounts, signs, or changes the user's wallet.
 */
export function discoverWalletProvider(
  target: WalletDiscoveryTarget,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Eip1193Provider | null> {
  const timeoutMs = options.timeoutMs ?? 300;
  return new Promise(resolve => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = options.signal;

    const cleanup = () => {
      target.removeEventListener(EIP6963_ANNOUNCE, onAnnouncement);
      signal?.removeEventListener("abort", onAbort);
      if (timer !== undefined) clearTimeout(timer);
    };
    const finish = (provider: Eip1193Provider | null) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(provider);
    };
    const onAbort = () => finish(null);
    const onAnnouncement = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== "object" || detail === null || !("info" in detail) || !("provider" in detail)) return;
      const info = (detail as { info?: unknown }).info;
      if (typeof info !== "object" || info === null || !("rdns" in info)
        || (info as { rdns?: unknown }).rdns !== QOREX_EIP6963_RDNS) return;
      const provider = asProvider((detail as { provider?: unknown }).provider);
      if (provider) finish(provider);
    };

    if (signal?.aborted) {
      finish(null);
      return;
    }
    target.addEventListener(EIP6963_ANNOUNCE, onAnnouncement);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      const qorexProvider = asProvider(target.qorex?.provider) ?? asProvider(target.qorex?.evm);
      finish(qorexProvider ?? asProvider(target.ethereum));
    }, timeoutMs);
    try {
      target.dispatchEvent(new Event(EIP6963_REQUEST));
    } catch {
      // A host without an Event implementation can still use the safe fallbacks.
    }
  });
}
