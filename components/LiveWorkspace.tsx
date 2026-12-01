"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useLiveSession } from "./ConnectSessionProvider";
import { WorkspaceShell } from "./WorkspaceShell";
import { LiveOperationDetail, LiveOperations } from "./LiveOperations";
import { LiveProposal } from "./LiveProposal";
import { WorkspaceSummary, ContractDetailsView } from "./WorkspaceDetails";
import { ContractRows, SignerRecords } from "./WorkspaceLists";
import { presentAuthorizedWorkspace } from "../frontend/live/workspace-wire";
import type { LiveWorkspacePresentation } from "../frontend/live/workspace-presentation";

type Loaded = { account: string; workspace: string; view: LiveWorkspacePresentation };

/** Protected data is rendered only while the live wallet and session still match its scope. */
export function LiveWorkspace({ workspaceId, segments }: { workspaceId: string; segments: string[] }) {
  const router = useRouter();
  const { identity, providerState, sessionState, disconnect, protectedFetch } = useLiveSession();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const returnPath = `/app/w/${encodeURIComponent(workspaceId)}/${segments.map(encodeURIComponent).join("/") || "overview"}`;
  const connectHref = `/connect?returnTo=${encodeURIComponent(returnPath)}`;
  const account = identity?.account;
  const workspace = identity?.workspaceId;
  const authorized = !!identity && providerState?.kind === "connected" && sessionState?.kind === "authenticated"
    && providerState.account.toLowerCase() === identity.account.toLowerCase()
    && providerState.chainId === 9800 && workspaceId.toLowerCase() === identity.workspaceId.toLowerCase();

  useEffect(() => {
    if (!authorized || !account || !workspace) { setLoaded(null); return; }
    const controller = new AbortController();
    setLoaded(null); setFailed(false);
    void (async () => {
      try {
        const response = await protectedFetch("/workspace/read", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: "{}", signal: controller.signal });
        if (response.status === 401) return;
        if (!response.ok) throw new Error("Workspace unavailable");
        const view = presentAuthorizedWorkspace(await response.json(), account, workspace);
        if (!controller.signal.aborted) setLoaded({ account, workspace, view });
      } catch { if (!controller.signal.aborted) setFailed(true); }
    })();
    return () => controller.abort();
  }, [authorized, account, workspace, retry, protectedFetch]);

  useEffect(() => {
    if (!authorized) {
      router.replace(connectHref);
    }
  }, [authorized, connectHref, router]);
  const current = authorized && loaded && account && workspace && loaded.account.toLowerCase() === account.toLowerCase()
    && loaded.workspace.toLowerCase() === workspace.toLowerCase() ? loaded.view : null;
  if (!authorized) return null;
  if (!current) return <main className="connection-main"><section className="connection-content" aria-live="polite"><h1>{failed ? "Workspace unavailable" : "Loading workspace"}</h1>{failed ? <button className="connection-action connection-action-primary" onClick={() => setRetry(n => n + 1)}>Try again</button> : null}</section></main>;

  const base = `/app/w/${workspaceId}`;
  const page = segments[0] || "overview";
  const target = segments[1] && current.targets.find(item => item.id.toLowerCase() === segments[1]!.toLowerCase());
  const eligible = current.signers.filter(signer => signer.eligibility?.label === "Eligible").length;
  const policyRows = [
    ["Pause", "Pause target", current.policy.pause], ["Unpause", "Pause target", current.policy.unpause],
    ["Update registry", "Registry target", current.policy.registry], ["Governance", "Workspace", current.policy.governance],
  ] as const;
  let content: React.ReactNode;
  if (page === "overview") content = <><div className="page-title"><h1>Overview</h1></div><WorkspaceSummary awaiting={null} quorumMet={null} linkedContracts={current.targets.length} /><section><h2>Operations</h2><p className="muted">Operation history is unavailable.</p></section><section><h2>Contracts</h2>{current.targets.map(item => <Link className="simple-record" href={item.href} key={item.id}><strong>{item.name}</strong><span className={item.state?.tone}>{item.state?.label}</span></Link>)}</section></>;
  else if (page === "contracts" && !segments[1]) content = <><div className="page-title"><h1>Contracts</h1></div><ContractRows rows={current.targets} /><section><h2>Integration</h2><Link className="button secondary" href="/developers">Developer quickstart</Link></section></>;
  else if (page === "contracts" && target) content = <ContractDetailsView name={target.name} backHref={`${base}/contracts`} authority={target.authority} state={target.state} operations={[]} history={<p className="muted">Operation history is unavailable.</p>} reference={{label:"Contract address",value:target.id}} />;
  else if (page === "policies" || page === "signers") content = <div className="policies-surface"><div className="page-title"><h1>Policies &amp; signers</h1></div><nav className="tabs tabs-toolbar" aria-label="Policies and signers"><Link href={`${base}/policies`} aria-current={page === "policies" ? "page" : undefined}>Policies</Link><Link href={`${base}/signers`} aria-current={page === "signers" ? "page" : undefined}>Signers</Link></nav>{page === "signers" ? <SignerRecords rows={current.signers} /> : <div className="records policy-records"><div className="record-head" aria-hidden="true"><span>Operation</span><span>Contract</span><span>Threshold</span><span>Eligible signers</span><span /></div>{policyRows.map(([label, contract, threshold]) => <div className="record" key={label}><strong>{label}</strong><span>{contract}</span><span>{threshold} of {eligible}</span><span>{eligible}</span></div>)}</div>}</div>;
  else if (page === "operations" && segments[1] === "new") content = <LiveProposal data={current} base={base} />;
  else if (page === "operations" && !segments[1]) content = <LiveOperations workspaceId={workspaceId} guardHash={current.workspace.runtimeCodeHash} executor={current.workspace.executor} />;
  else if (page === "operations" && segments[1]) content = <LiveOperationDetail workspaceId={workspaceId} guardHash={current.workspace.runtimeCodeHash} executor={current.workspace.executor} proposalId={segments[1]} />;
  else content = <><div className="page-title"><h1>{page === "operations" ? "Operations" : "Workspace"}</h1></div><div className="center-state"><h2>Not available</h2><Link className="button secondary" href={`${base}/overview`}>Back to overview</Link></div></>;
  return <WorkspaceShell mode="live" workspaceName={current.workspace.name} identityLabel={account!} basePath={base} verifiedNetworkLabel="Diana testnet" activeDestination={page} focused={false} onDisconnect={() => void disconnect().then(cleared => { if (cleared) router.replace("/connect"); })}>{content}</WorkspaceShell>;
}
