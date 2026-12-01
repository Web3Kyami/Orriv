"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { ConnectionView, type ConnectionViewState } from "./ConnectionView";
import { useLiveSession } from "./ConnectSessionProvider";
import { getConnectEntryState, getSafeWorkspaceReturnTo } from "../frontend/connect-entry-state";

function SessionHold({ cleanupFailed, onRetry, onOpenWorkspace, onDisconnect }: {
  cleanupFailed?: boolean;
  onRetry: () => void;
  onOpenWorkspace: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div className="connection-view" data-state={cleanupFailed ? "session-cleanup-failed" : "session-verified-hold"}>
      <header className="connection-brand" aria-label="Orriv">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        <span>orriv</span>
      </header>
      <main className="connection-main">
        <section className="connection-content">
          <div className="connection-message">
            <h1>{cleanupFailed ? "Session cleanup incomplete" : "Identity verified"}</h1>
            <p>{cleanupFailed
              ? "The session could not be cleared. Retry cleanup before continuing."
              : "Your wallet identity and workspace access are verified."}</p>
          </div>
          <div className="connection-actions">
            {cleanupFailed ? (
              <button className="connection-action connection-action-primary" type="button" onClick={onRetry}>Retry cleanup</button>
            ) : (
              <>
                <button className="connection-action connection-action-primary" type="button" onClick={onOpenWorkspace}>Open workspace</button>
                <button className="connection-action" type="button" onClick={onDisconnect}>Disconnect</button>
              </>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}

export function ConnectEntry() {
  const router = useRouter();
  const live = useLiveSession();
  const entryState = getConnectEntryState(live.apiEnabled, live.providerState, live.sessionState, live.workspaceRead);

  const startConnection = useCallback(async () => {
    const result = await live.connect();
    if (result.kind === "ready") {
      const returnTo = new URLSearchParams(window.location.search).get("returnTo");
      router.push(getSafeWorkspaceReturnTo(returnTo, result.workspaceId) ?? `/app/w/${result.workspaceId}/overview`);
    }
  }, [live.connect, router]);

  const returnHome = useCallback(async () => {
    if (await live.disconnect()) router.push("/");
  }, [live.disconnect, live.runtime, router]);

  if (entryState.kind === "session-verified-hold" || entryState.kind === "session-cleanup-failed") {
    return (
      <SessionHold
        cleanupFailed={entryState.kind === "session-cleanup-failed"}
        onRetry={() => void live.retryCleanup()}
        onOpenWorkspace={() => {
          if (live.identity) router.push(`/app/w/${live.identity.workspaceId}/overview`);
        }}
        onDisconnect={() => void live.disconnect()}
      />
    );
  }

  const viewState: ConnectionViewState = entryState.state === "wrong-network"
    ? { kind: "wrong-network", expectedChainId: entryState.expectedChainId }
    : entryState.state === "unavailable"
      ? { kind: "unavailable", reason: entryState.reason ?? "not-configured" }
      : { kind: entryState.state };

  return (
    <ConnectionView
      state={viewState}
      onConnect={() => void startConnection()}
      onRetry={() => void startConnection()}
      onCancel={live.cancel}
      onCheckNetwork={() => void startConnection()}
      onDisconnect={() => void live.disconnect()}
      onBack={() => void returnHome()}
      onOpenDemo={() => router.push("/demo")}
    />
  );
}
