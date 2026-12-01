import type { ProviderState } from "./provider/diana-provider.ts";
import type { SessionClientState } from "./provider/session-client.ts";

export type ConnectEntryState =
  | { kind: "view"; state: "disconnected" | "connecting" | "wrong-network" | "unavailable" | "checking-access"; reason?: "not-configured" | "request-failed"; expectedChainId?: number }
  | { kind: "session-verified-hold" }
  | { kind: "session-cleanup-failed" };

export function getSafeWorkspaceReturnTo(value: string | null, workspaceId: string): string | null {
  if (!value || !/^0x[0-9a-f]{40}$/i.test(workspaceId) || value.includes("?") || value.includes("#")
    || value.includes("\\") || value.startsWith("//")) return null;
  if (!/^\/app\/w\/0x[0-9a-f]{40}(?:\/[A-Za-z0-9_-]+)*$/i.test(value)) return null;
  const routeWorkspace = value.split("/")[3];
  if (!routeWorkspace || routeWorkspace.toLowerCase() !== workspaceId.toLowerCase()) return null;
  return value;
}

export function getConnectEntryState(
  apiEnabled: boolean,
  provider: ProviderState | null,
  session: SessionClientState | null,
  workspaceRead: "idle" | "checking" | "ready" | "failed" = "idle",
): ConnectEntryState {
  if (!apiEnabled) return { kind: "view", state: "unavailable", reason: "not-configured" };
  if (session?.kind === "authenticated" && workspaceRead === "ready") return { kind: "session-verified-hold" };
  if (session?.kind === "authenticated" && workspaceRead !== "ready") {
    return { kind: "view", state: "checking-access" };
  }
  if (session?.kind === "error" && session.reason === "stale-session-cleanup-failed") {
    return { kind: "session-cleanup-failed" };
  }
  if (workspaceRead === "failed") return { kind: "view", state: "unavailable", reason: "request-failed" };
  if (session?.kind === "signing") return { kind: "view", state: "connecting" };
  if (session?.kind === "verifying" || session?.kind === "logging-out") {
    return { kind: "view", state: "checking-access" };
  }
  if (session?.kind === "error") return { kind: "view", state: "unavailable", reason: "request-failed" };
  if (!provider || provider.kind === "unavailable") return { kind: "view", state: "unavailable", reason: "not-configured" };
  if (provider.kind === "connecting") return { kind: "view", state: "connecting" };
  if (provider.kind === "wrong-network") return { kind: "view", state: "wrong-network", expectedChainId: provider.expectedChainId };
  if (provider.kind === "error") return { kind: "view", state: "unavailable", reason: "request-failed" };
  return { kind: "view", state: "disconnected" };
}
