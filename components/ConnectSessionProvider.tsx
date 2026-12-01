"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import type { ProviderState } from "../frontend/provider/diana-provider.ts";
import type { SessionClientState } from "../frontend/provider/session-client.ts";
import { createProtectedWorkspaceFetch } from "../frontend/protected-workspace-fetch";
import { discoverWalletProvider } from "../frontend/provider/wallet-discovery";
import { createConnectSession, requestConnectSession, type ConnectSessionResult } from "../frontend/connect-session";

export type LiveIdentity = { account: string; chainId: number; workspaceId: string };

export type LiveSessionContextValue = {
  runtime: ReturnType<typeof createConnectSession> | null;
  providerState: ProviderState | null;
  sessionState: SessionClientState | null;
  identity: LiveIdentity | null;
  apiEnabled: boolean;
  workspaceRead: "idle" | "checking" | "ready" | "failed";
  connect(): Promise<ConnectSessionResult>;
  cancel(): void;
  disconnect(): Promise<boolean>;
  retryCleanup(): Promise<boolean>;
  protectedFetch(input: string, init?: RequestInit): Promise<Response>;
};

type Runtime = ReturnType<typeof createConnectSession>;
let sharedRuntime: Runtime | null = null;
let sharedIdentity: LiveIdentity | null = null;
const LiveSessionContext = createContext<LiveSessionContextValue | null>(null);

export function useLiveSession(): LiveSessionContextValue {
  const context = useContext(LiveSessionContext);
  if (!context) throw new Error("useLiveSession must be used inside ConnectSessionProvider");
  return context;
}

export function ConnectSessionProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const liveRoute = pathname === "/connect" || pathname === "/app" || pathname.startsWith("/app/");
  const apiEnabled = (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET === "true")
    && process.env.NEXT_PUBLIC_ORRIV_SESSION_ENABLED === "true" && liveRoute;
  const [runtime, setRuntime] = useState<LiveSessionContextValue["runtime"]>(sharedRuntime);
  const [providerState, setProviderState] = useState<ProviderState | null>(() => sharedRuntime?.connection.getSnapshot() ?? null);
  const [sessionState, setSessionState] = useState<SessionClientState | null>(() => sharedRuntime?.session.getSnapshot() ?? null);
  const [identity, setIdentityState] = useState<LiveIdentity | null>(sharedIdentity);
  const [workspaceRead, setWorkspaceRead] = useState<LiveSessionContextValue["workspaceRead"]>("idle");
  const identityRef = useRef<LiveIdentity | null>(sharedIdentity);
  const runtimeRef = useRef<LiveSessionContextValue["runtime"]>(sharedRuntime);

  const updateIdentity = useCallback((next: LiveIdentity | null) => {
    sharedIdentity = next;
    identityRef.current = next;
    setIdentityState(next);
  }, []);

  useEffect(() => {
    if (!apiEnabled) return;
    const controller = new AbortController();
    const existing = runtimeRef.current ?? sharedRuntime;
    if (existing) {
      runtimeRef.current = existing;
      setRuntime(existing);
      setProviderState(existing.connection.getSnapshot());
      setSessionState(existing.session.getSnapshot());
      return () => controller.abort();
    }
    void discoverWalletProvider(window as Window & { ethereum?: unknown; qorex?: { provider?: unknown; evm?: unknown } }, { signal: controller.signal })
      .then(injected => {
        if (!injected || controller.signal.aborted) return;
        const active = createConnectSession(injected, () => window.location.origin);
        sharedRuntime = active;
        runtimeRef.current = active;
        setRuntime(active);
        setProviderState(active.connection.getSnapshot());
        setSessionState(active.session.getSnapshot());
        const existingIdentity = sharedIdentity;
        if (existingIdentity) {
          const current = active.connection.getSnapshot();
          if (current.kind === "connected" && active.session.getSnapshot().kind === "authenticated"
            && current.account.toLowerCase() === existingIdentity.account.toLowerCase() && current.chainId === existingIdentity.chainId) {
            identityRef.current = existingIdentity;
            setIdentityState(existingIdentity);
          } else updateIdentity(null);
        }
      });
    return () => controller.abort();
  }, [apiEnabled, updateIdentity]);

  useEffect(() => {
    if (!runtime) return;
    const active = runtime;
    const removeProviderListener = active.connection.subscribe(next => {
      setProviderState(next);
      const currentIdentity = identityRef.current;
      if (next.kind !== "connected" || (currentIdentity
        && (next.account.toLowerCase() !== currentIdentity.account.toLowerCase() || next.chainId !== currentIdentity.chainId))) {
        updateIdentity(null);
        if (next.kind === "disconnected" || next.kind === "unavailable") setWorkspaceRead("idle");
      }
    });
    const removeSessionListener = active.session.subscribe(next => {
      setSessionState(next);
      if (next.kind !== "authenticated") updateIdentity(null);
    });
    return () => {
      removeProviderListener();
      removeSessionListener();
    };
  }, [runtime, updateIdentity]);

  const connect = useCallback(async (): Promise<ConnectSessionResult> => {
    const active = runtimeRef.current;
    if (!apiEnabled || !active) return { kind: "session-unavailable" };
    setWorkspaceRead("checking");
    const result = await requestConnectSession(active);
    if (result.kind === "ready") {
      const current = active.connection.getSnapshot();
      if (current.kind === "connected" && active.session.getSnapshot().kind === "authenticated"
        && current.account.toLowerCase() === result.account.toLowerCase() && current.chainId === result.chainId) {
        setWorkspaceRead("ready");
        updateIdentity(result);
      } else {
        setWorkspaceRead("failed");
        updateIdentity(null);
        await active.session.logout();
        return { kind: "workspace-unavailable" };
      }
    } else {
      setWorkspaceRead("failed");
      updateIdentity(null);
    }
    return result;
  }, [apiEnabled, updateIdentity]);

  const cancel = useCallback(() => {
    const active = runtimeRef.current;
    if (!active) return;
    const session = active.session.getSnapshot();
    if (session.kind === "verifying") void active.session.logout();
    active.connection.cancel();
    updateIdentity(null);
  }, [updateIdentity]);

  const disconnect = useCallback(async (): Promise<boolean> => {
    const active = runtimeRef.current;
    if (!active) return true;
    const session = active.session.getSnapshot();
    if (session.kind === "authenticated" || session.kind === "verifying" || session.kind === "logging-out"
      || (session.kind === "error" && session.reason === "stale-session-cleanup-failed")) {
      await active.session.logout();
      if (active.session.getSnapshot().kind !== "idle") return false;
    } else if (session.kind === "signing") {
      active.connection.cancel();
      updateIdentity(null);
      return true;
    }
    active.connection.cancel();
    setWorkspaceRead("idle");
    updateIdentity(null);
    return true;
  }, [updateIdentity]);

  const retryCleanup = useCallback(async (): Promise<boolean> => {
    const active = runtimeRef.current;
    if (!active) return false;
    await active.session.logout();
    const cleaned = active.session.getSnapshot().kind === "idle";
    if (cleaned) {
      active.connection.cancel();
      setWorkspaceRead("idle");
    }
    updateIdentity(null);
    return cleaned;
  }, [updateIdentity]);

  const protectedFetch = useCallback(createProtectedWorkspaceFetch(
    (...args) => window.fetch(...args),
    () => identityRef.current,
    () => {
      updateIdentity(null);
      setWorkspaceRead("idle");
      const active = runtimeRef.current;
      if (active) void active.session.logout();
    },
  ), [updateIdentity]);

  return (
    <LiveSessionContext.Provider value={{
      runtime, providerState, sessionState, identity, apiEnabled, workspaceRead,
      connect, cancel, disconnect, retryCleanup, protectedFetch,
    }}>
      {children}
    </LiveSessionContext.Provider>
  );
}
