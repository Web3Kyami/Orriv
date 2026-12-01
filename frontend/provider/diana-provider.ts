export const DIANA_CHAIN_ID = 9800;

export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export type ProviderState =
  | { kind: "unavailable" }
  | { kind: "disconnected" }
  | { kind: "connecting" }
  | { kind: "connected"; account: string; chainId: number }
  | { kind: "wrong-network"; account: string; chainId: number; expectedChainId: number }
  | { kind: "error"; reason: "request-failed" };

type Listener = (state: ProviderState) => void;

function parseChainId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  const parsed = Number.parseInt(value, 16);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

type AccountResult = { kind: "empty" } | { kind: "valid"; account: string } | { kind: "malformed" };

function parseAccounts(value: unknown): AccountResult {
  if (!Array.isArray(value) || !value.every(account => typeof account === "string" && /^0x[0-9a-f]{40}$/i.test(account))) {
    return { kind: "malformed" };
  }
  return value.length === 0 ? { kind: "empty" } : { kind: "valid", account: value[0] as string };
}

/** EIP-1193 account/network state only. It never signs, switches chains, or handles keys. */
export class DianaProviderConnection {
  private readonly provider: Eip1193Provider | undefined;
  private readonly listeners = new Set<Listener>();
  private generation = 0;
  private disposed = false;
  private state: ProviderState;
  private observedAccount: string | null = null;
  private readonly handleAccountsChanged = (...args: unknown[]) => {
    this.generation++;
    const result = parseAccounts(args[0]);
    if (result.kind === "malformed") {
      this.observedAccount = null;
      this.setState({ kind: "error", reason: "request-failed" });
    } else if (result.kind === "empty") {
      this.observedAccount = null;
      this.setState({ kind: "disconnected" });
    } else {
      this.observedAccount = result.account;
      this.setState({ kind: "connecting" });
      void this.refreshForAccount(result.account);
    }
  };
  private readonly handleChainChanged = (...args: unknown[]) => {
    this.generation++;
    const chainId = parseChainId(args[0]);
    const account = this.observedAccount;
    if (!account) this.setState({ kind: "disconnected" });
    else if (chainId === null) this.setState({ kind: "error", reason: "request-failed" });
    else this.setAccountNetwork(account, chainId);
  };
  private readonly handleDisconnect = () => {
    this.generation++;
    this.observedAccount = null;
    this.setState({ kind: "disconnected" });
  };

  constructor(provider?: Eip1193Provider, expectedChainId = DIANA_CHAIN_ID) {
    this.provider = provider;
    this.expectedChainId = expectedChainId;
    this.state = provider ? { kind: "disconnected" } : { kind: "unavailable" };
    provider?.on?.("accountsChanged", this.handleAccountsChanged);
    provider?.on?.("chainChanged", this.handleChainChanged);
    provider?.on?.("disconnect", this.handleDisconnect);
  }

  readonly expectedChainId: number;

  getSnapshot(): ProviderState { return this.state; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect(): Promise<void> {
    if (!this.provider || this.disposed) return;
    const requestId = ++this.generation;
    this.setState({ kind: "connecting" });
    try {
      const accounts = await this.provider.request({ method: "eth_requestAccounts" });
      if (!this.isCurrent(requestId)) return;
      const result = parseAccounts(accounts);
      if (result.kind === "malformed") {
        this.observedAccount = null;
        this.setState({ kind: "error", reason: "request-failed" });
        return;
      }
      if (result.kind === "empty") {
        this.observedAccount = null;
        this.setState({ kind: "disconnected" });
        return;
      }
      const account = result.account;
      this.observedAccount = account;
      const chain = await this.provider.request({ method: "eth_chainId" });
      if (!this.isCurrent(requestId)) return;
      const chainId = parseChainId(chain);
      if (chainId === null) this.setState({ kind: "error", reason: "request-failed" });
      else this.setAccountNetwork(account, chainId);
    } catch {
      if (this.isCurrent(requestId)) this.setState({ kind: "error", reason: "request-failed" });
    }
  }

  /** Invalidates an in-flight request without asking the wallet to revoke its permission. */
  cancel(): void {
    if (this.disposed) return;
    this.generation++;
    this.observedAccount = null;
    this.setState(this.provider ? { kind: "disconnected" } : { kind: "unavailable" });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.provider?.removeListener?.("accountsChanged", this.handleAccountsChanged);
    this.provider?.removeListener?.("chainChanged", this.handleChainChanged);
    this.provider?.removeListener?.("disconnect", this.handleDisconnect);
    this.listeners.clear();
  }

  private isCurrent(requestId: number): boolean { return !this.disposed && requestId === this.generation; }
  private setAccountNetwork(account: string, chainId: number): void {
    this.setState(chainId === this.expectedChainId
      ? { kind: "connected", account, chainId }
      : { kind: "wrong-network", account, chainId, expectedChainId: this.expectedChainId });
  }
  private async refreshForAccount(account: string): Promise<void> {
    const requestId = this.generation;
    try {
      const chain = await this.provider?.request({ method: "eth_chainId" });
      if (!this.isCurrent(requestId)) return;
      const chainId = parseChainId(chain);
      if (chainId === null) this.setState({ kind: "error", reason: "request-failed" });
      else this.setAccountNetwork(account, chainId);
    } catch {
      if (this.isCurrent(requestId)) this.setState({ kind: "error", reason: "request-failed" });
    }
  }
  private setState(state: ProviderState): void {
    if (this.disposed) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}
