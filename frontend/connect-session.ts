// @ts-expect-error Node's strip-types runner requires explicit TypeScript extensions.
import { DianaProviderConnection, type Eip1193Provider } from "./provider/diana-provider.ts";
// @ts-expect-error Node's strip-types runner requires explicit TypeScript extensions.
import { SessionClient } from "./provider/session-client.ts";
// @ts-expect-error Node's strip-types runner requires explicit TypeScript extensions.
import { BrowserSessionTransport, type FetchLike } from "./browser-session-transport.ts";

/** Creates the wallet/session pair for an explicitly enabled, same-origin session API. */
export function createConnectSession(provider: Eip1193Provider, origin: () => string, fetcher?: FetchLike) {
  const connection = new DianaProviderConnection(provider);
  const transport = new BrowserSessionTransport(fetcher, origin);
  const session = new SessionClient({
    connection,
    provider,
    transport,
    getOrigin: origin,
  });
  return {
    /** Read-only EIP-1193 transport for explicit wallet actions; it never exposes keys. */
    provider,
    connection,
    session,
    transport,
    async dispose() {
      const current = session.getSnapshot();
      if (current.kind === "signing" || current.kind === "verifying" || current.kind === "authenticated"
        || current.kind === "logging-out" || (current.kind === "error" && current.reason === "stale-session-cleanup-failed")) {
        await session.logout();
      }
      session.dispose();
      connection.dispose();
    },
  };
}

/** Connects only after the explicit entry action, then starts identity verification. */
export type ConnectSessionResult =
  | { kind: "ready"; account: string; chainId: number; workspaceId: string }
  | { kind: "session-unavailable" | "workspace-unavailable" };

export async function requestConnectSession(runtime: ReturnType<typeof createConnectSession>): Promise<ConnectSessionResult> {
  if (runtime.connection.getSnapshot().kind !== "connected") await runtime.connection.connect();
  const connection = runtime.connection.getSnapshot();
  if (connection.kind !== "connected") return { kind: "session-unavailable" };
  await runtime.session.beginSession();
  if (runtime.session.getSnapshot().kind !== "authenticated") return { kind: "session-unavailable" };
  try {
    const workspace = await runtime.transport.readWorkspace(connection.account);
    const latest = runtime.connection.getSnapshot();
    if (latest.kind !== "connected" || latest.account.toLowerCase() !== connection.account.toLowerCase()
      || runtime.session.getSnapshot().kind !== "authenticated" || workspace.chainId !== connection.chainId) {
      await runtime.session.logout();
      return { kind: "workspace-unavailable" };
    }
    return { kind: "ready", account: workspace.address, chainId: workspace.chainId, workspaceId: workspace.workspaceId };
  } catch {
    await runtime.session.logout();
    return { kind: "workspace-unavailable" };
  }
}
