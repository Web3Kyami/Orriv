"use client";

import { useEffect, useState, type ReactNode } from "react";
import "./connection.css";

export type ConnectionWorkspace = {
  /** Stable identifier supplied by the authorized workspace source. */
  id: string;
  /** Exact display name supplied by the authorized workspace source. */
  name: string;
};

export type ConnectionViewState =
  | { kind: "disconnected" }
  | { kind: "connecting" }
  | { kind: "wrong-network"; expectedChainId?: number }
  | { kind: "unavailable"; reason: "not-configured" | "request-failed" }
  | { kind: "checking-access" }
  | { kind: "workspace-choice"; workspaces: readonly ConnectionWorkspace[] }
  | { kind: "access-denied" }
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "empty" };

export type ConnectionViewProps = {
  state: ConnectionViewState;
  onConnect?: () => void;
  onCancel?: () => void;
  onCheckNetwork?: () => void;
  onRetry?: () => void;
  onDisconnect?: () => void;
  onChooseWorkspace?: (workspaceId: string) => void;
  onChooseDifferentWorkspace?: () => void;
  onCreateWorkspace?: () => void;
  onBack?: () => void;
  onOpenDemo?: () => void;
};

type ActionProps = {
  actionKey: string;
  children: ReactNode;
  kind?: "primary" | "secondary";
  onClick?: () => void;
};

function Action({ actionKey, children, kind = "secondary", onClick }: ActionProps): ReactNode {
  if (!onClick) return null;
  return (
    <button key={actionKey} className={`connection-action connection-action-${kind}`} onClick={onClick} type="button">
      {children}
    </button>
  );
}

function BusyMark() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 300);
    return () => window.clearTimeout(timer);
  }, []);
  return shown ? <img className="connection-spinner" src="/icons/circle-notch.svg" width="24" height="24" alt="" /> : null;
}

function Brand() {
  return (
    <header className="connection-brand" aria-label="Orriv">
      <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
      <span>orriv</span>
    </header>
  );
}

function ActionRow({ children }: { children: ReactNode }) {
  return <div className="connection-actions">{children}</div>;
}

export function ConnectionView({
  state,
  onConnect,
  onCancel,
  onCheckNetwork,
  onRetry,
  onDisconnect,
  onChooseWorkspace,
  onChooseDifferentWorkspace,
  onCreateWorkspace,
  onBack,
  onOpenDemo,
}: ConnectionViewProps) {
  let title = "";
  let description: string | null = null;
  let busy = false;
  let actions: ReactNode[] = [];
  let content: ReactNode = null;

  switch (state.kind) {
    case "disconnected":
      title = "Connect your wallet";
      description = "Use a wallet supported on Diana testnet.";
      actions = [
        Action({ actionKey: "connect", kind: "primary", onClick: onConnect, children: "Connect wallet" }),
        Action({ actionKey: "back", onClick: onBack, children: "Back to Orriv" }),
        Action({ actionKey: "demo", onClick: onOpenDemo, children: "Try simulation" }),
      ].filter(Boolean);
      break;
    case "connecting":
      title = "Waiting for your wallet";
      description = "Complete the connection request in your wallet.";
      busy = true;
      actions = [Action({ actionKey: "cancel", onClick: onCancel, children: "Cancel" })].filter(Boolean);
      break;
    case "wrong-network":
      title = "Switch to Diana testnet";
      description = state.expectedChainId === undefined
        ? "Switch to Diana testnet, then check the network."
        : `Select chain ID ${state.expectedChainId} in your wallet, then check the network.`;
      actions = [
        Action({ actionKey: "check-network", kind: "primary", onClick: onCheckNetwork, children: "Check network" }),
        Action({ actionKey: "disconnect", onClick: onDisconnect, children: "Disconnect" }),
      ].filter(Boolean);
      break;
    case "unavailable":
      if (state.reason === "not-configured") {
        title = "Live connection unavailable";
        description = "No account is connected.";
        actions = [
          Action({ actionKey: "back", onClick: onBack, children: "Back to Orriv" }),
          Action({ actionKey: "demo", onClick: onOpenDemo, children: "Try simulation" }),
        ].filter(Boolean);
      } else {
        title = "Connection not completed";
        description = "The wallet request did not complete.";
        actions = [
          Action({ actionKey: "retry", kind: "primary", onClick: onRetry, children: "Try again" }),
          Action({ actionKey: "back", onClick: onBack, children: "Back to Orriv" }),
          Action({ actionKey: "demo", onClick: onOpenDemo, children: "Try simulation" }),
        ].filter(Boolean);
      }
      break;
    case "checking-access":
      title = "Checking workspace access";
      description = "Verifying your connected identity and workspace permissions.";
      busy = true;
      actions = [Action({ actionKey: "disconnect", onClick: onDisconnect, children: "Disconnect" })].filter(Boolean);
      break;
    case "workspace-choice":
      if (state.workspaces.length) {
        title = "Choose a workspace";
        content = (
          <ul className="connection-workspaces" aria-label="Available workspaces">
            {state.workspaces.map(workspace => (
              <li key={workspace.id}>
                {onChooseWorkspace ? (
                  <button className="connection-workspace" type="button" onClick={() => onChooseWorkspace(workspace.id)}>
                    <span>{workspace.name}</span><img className="connection-workspace-arrow" src="/icons/caret-right.svg" width="18" height="18" alt="" />
                  </button>
                ) : <span className="connection-workspace connection-workspace-static">{workspace.name}</span>}
              </li>
            ))}
          </ul>
        );
        if (!onChooseWorkspace) content = <>{content}<p className="connection-unavailable-note" role="status">Opening a workspace is unavailable.</p></>;
      } else {
        title = "Create your workspace";
        description = null;
      }
      actions = [
        Action({ actionKey: "create-workspace", kind: "primary", onClick: onCreateWorkspace, children: "Create workspace" }),
        Action({ actionKey: "disconnect", onClick: onDisconnect, children: "Disconnect" }),
      ].filter(Boolean);
      break;
    case "access-denied":
      title = "Access not available";
      description = "Your identity does not have access to this workspace.";
      actions = [
        Action({ actionKey: "choose-workspace", kind: "primary", onClick: onChooseDifferentWorkspace, children: "Choose workspace" }),
        Action({ actionKey: "disconnect", onClick: onDisconnect, children: "Disconnect" }),
      ].filter(Boolean);
      break;
    case "loading":
      title = "Loading workspace";
      description = "Workspace information is loading.";
      busy = true;
      actions = [Action({ actionKey: "cancel", onClick: onCancel, children: "Cancel" })].filter(Boolean);
      break;
    case "error":
      title = "Workspace could not be loaded";
      description = "Your workspace is not available right now.";
      actions = [
        Action({ actionKey: "retry", kind: "primary", onClick: onRetry, children: "Try again" }),
        Action({ actionKey: "back", onClick: onBack, children: "Back to Orriv" }),
        Action({ actionKey: "demo", onClick: onOpenDemo, children: "Try simulation" }),
      ].filter(Boolean);
      break;
    case "empty":
      title = "Create your workspace";
      description = null;
      actions = [
        Action({ actionKey: "create-workspace", kind: "primary", onClick: onCreateWorkspace, children: "Create workspace" }),
        Action({ actionKey: "disconnect", onClick: onDisconnect, children: "Disconnect" }),
      ].filter(Boolean);
      break;
  }

  const hasActions = actions.length > 0;

  return (
    <div className="connection-view" data-state={state.kind}>
      <Brand />
      <main className="connection-main" aria-busy={busy || undefined}>
        <section className="connection-content" aria-live={busy ? "polite" : undefined}>
          {busy && <BusyMark key={state.kind} />}
          <div className="connection-message">
            <h1>{title}</h1>
            {description && <p>{description}</p>}
          </div>
          {content}
          {hasActions && <ActionRow>{actions}</ActionRow>}
        </section>
      </main>
    </div>
  );
}
