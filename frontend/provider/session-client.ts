import type { Eip1193Provider, ProviderState } from "./diana-provider.ts";

export interface SessionConnection {
  readonly expectedChainId: number;
  getSnapshot(): ProviderState;
  subscribe(listener: (state: ProviderState) => void): () => void;
}

export interface SessionChallenge {
  challengeId: string;
  message: string;
}

export interface SessionVerification {
  authenticated: boolean;
}

export interface SessionTransport {
  challenge(address: string): Promise<SessionChallenge>;
  verify(challengeId: string, signature: string): Promise<SessionVerification>;
  logout(): Promise<void>;
}

export type SessionClientState =
  | { kind: "idle" }
  | { kind: "signing" }
  | { kind: "verifying" }
  | { kind: "authenticated" }
  | { kind: "logging-out" }
  | { kind: "error"; reason: "wallet-unavailable" | "wrong-network" | "wallet-rejected" | "provider-changed" | "origin-changed" | "request-failed" | "session-not-established" | "stale-session-cleanup-failed" };

type Listener = (state: SessionClientState) => void;
type Context = { account: string; chainId: number; origin: string };

/**
 * Coordinates identity-only wallet challenge verification. A connected wallet is never
 * treated as an authenticated server session, and the signed challenge is not a PQ approval.
 */
export class SessionClient {
  private readonly connection: SessionConnection;
  private readonly provider: Eip1193Provider;
  private readonly transport: SessionTransport;
  private readonly getOrigin: () => string;
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribeConnection: () => void;
  private state: SessionClientState = { kind: "idle" };
  private generation = 0;
  private busy = false;
  private disposed = false;
  private operation: "session" | "logout" | null = null;
  private activeSession: Promise<void> | null = null;
  private logoutPromise: Promise<void> | null = null;
  private sessionMayHaveCookie = false;

  constructor(args: {
    connection: SessionConnection;
    provider: Eip1193Provider;
    transport: SessionTransport;
    getOrigin: () => string;
  }) {
    this.connection = args.connection;
    this.provider = args.provider;
    this.transport = args.transport;
    this.getOrigin = args.getOrigin;
    this.unsubscribeConnection = this.connection.subscribe(() => {
      if (this.disposed || this.operation === "logout") return;
      this.generation++;
      if (this.sessionMayHaveCookie) {
        void this.logout();
      } else if (this.operation === "session") {
        this.setState({ kind: "error", reason: "provider-changed" });
      }
    });
  }

  getSnapshot(): SessionClientState { return this.state; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Must be called from an explicit user action; signs only the server's identity challenge. */
  beginSession(): Promise<void> {
    if (this.disposed || this.busy || this.logoutPromise || this.sessionMayHaveCookie) return Promise.resolve();
    const context = this.captureContext();
    if (!context) return Promise.resolve();
    this.busy = true;
    this.operation = "session";
    const generation = ++this.generation;
    this.setState({ kind: "signing" });
    const task = Promise.resolve().then(() => this.runSession(context, generation));
    this.activeSession = task.finally(() => {
      this.busy = false;
      if (this.operation === "session") this.operation = null;
      this.activeSession = null;
    });
    return this.activeSession;
  }

  /** Invalidates pending work and revokes any possibly established server session. */
  cancel(): void {
    if (this.disposed) return;
    if (this.operation === "logout") return;
    if (this.busy || this.sessionMayHaveCookie || this.state.kind === "authenticated") {
      void this.logout();
      return;
    }
    this.generation++;
    this.setState({ kind: "idle" });
  }

  /** Single-flight logout. Pending verification is invalidated and awaited before logout is sent. */
  logout(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.logoutPromise) return this.logoutPromise;
    this.generation++;
    const priorSession = this.activeSession;
    const task = Promise.resolve().then(async () => {
      if (priorSession) await priorSession;
      if (this.disposed) return;
      this.busy = true;
      this.operation = "logout";
      try {
        await this.transport.logout();
        this.sessionMayHaveCookie = false;
        if (!this.disposed) this.setState({ kind: "idle" });
      } catch {
        // Keep sessionMayHaveCookie true: a failed response cannot prove the cookie is gone.
        if (!this.disposed) this.setState({ kind: "error", reason: "stale-session-cleanup-failed" });
      } finally {
        this.busy = false;
        this.operation = null;
      }
    });
    this.logoutPromise = task.finally(() => { this.logoutPromise = null; });
    this.setState({ kind: "logging-out" });
    return this.logoutPromise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.unsubscribeConnection();
    this.listeners.clear();
  }

  private async runSession(context: Context, generation: number): Promise<void> {
    let verifyStarted = false;
    try {
      this.assertCurrent(context, generation);
      const challenge = await this.transport.challenge(context.account);
      this.assertCurrent(context, generation);
      if (!challenge || typeof challenge.challengeId !== "string" || !challenge.challengeId || typeof challenge.message !== "string" || !challenge.message) {
        throw new FlowError("request-failed");
      }

      this.assertCurrent(context, generation);
      let signature: unknown;
      try {
        signature = await this.provider.request({ method: "personal_sign", params: [challenge.message, context.account] });
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 4001) throw new FlowError("wallet-rejected");
        throw error;
      }
      this.assertCurrent(context, generation);
      if (typeof signature !== "string" || !/^0x[0-9a-f]+$/i.test(signature)) throw new FlowError("request-failed");

      this.setState({ kind: "verifying" });
      this.assertCurrent(context, generation);
      verifyStarted = true;
      this.sessionMayHaveCookie = true;
      const result = await this.transport.verify(challenge.challengeId, signature);
      this.assertCurrent(context, generation);
      if (!result || result.authenticated !== true) throw new FlowError("session-not-established");
      this.setState({ kind: "authenticated" });
    } catch (error) {
      if (verifyStarted && !this.logoutPromise) {
        // A verify request can set an HttpOnly cookie even if its response is lost or stale.
        try {
          await this.transport.logout();
          this.sessionMayHaveCookie = false;
        } catch {
          if (!this.disposed) this.setState({ kind: "error", reason: "stale-session-cleanup-failed" });
          return;
        }
      }
      if (!this.disposed && generation === this.generation) {
        const reason = error instanceof FlowError ? error.reason : "request-failed";
        this.setState({ kind: "error", reason });
      }
    }
  }

  private captureContext(): Context | null {
    const snapshot = this.connection.getSnapshot();
    if (snapshot.kind !== "connected") {
      const reason = snapshot.kind === "wrong-network" ? "wrong-network" : "wallet-unavailable";
      this.setState({ kind: "error", reason });
      return null;
    }
    try {
      const origin = this.getOrigin();
      if (!origin) throw new Error("origin unavailable");
      return { account: snapshot.account, chainId: snapshot.chainId, origin };
    } catch {
      this.setState({ kind: "error", reason: "origin-changed" });
      return null;
    }
  }

  private assertCurrent(context: Context, generation: number): void {
    if (this.disposed || generation !== this.generation) throw new FlowError("provider-changed");
    const snapshot = this.connection.getSnapshot();
    if (snapshot.kind !== "connected" || snapshot.account.toLowerCase() !== context.account.toLowerCase() || snapshot.chainId !== context.chainId || snapshot.chainId !== this.connection.expectedChainId) {
      throw new FlowError("provider-changed");
    }
    try {
      if (this.getOrigin() !== context.origin) throw new FlowError("origin-changed");
    } catch (error) {
      if (error instanceof FlowError) throw error;
      throw new FlowError("origin-changed");
    }
  }

  private setState(state: SessionClientState): void {
    if (this.disposed) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}

class FlowError extends Error {
  readonly reason: Extract<SessionClientState, { kind: "error" }>["reason"];
  constructor(reason: Extract<SessionClientState, { kind: "error" }>["reason"]) {
    super(reason);
    this.reason = reason;
  }
}
