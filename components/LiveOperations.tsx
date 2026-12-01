"use client";
import { Fragment, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { parseHistoryPage, type HistoryPage, type HistoryProposal } from "../frontend/live/history-wire";
import { describeProposalAction, parseProposalDetailResponse, type ProposalDetail } from "../frontend/live/proposal-detail-wire";
import { LiveApproval } from "./LiveApproval";
import { LiveExecution } from "./LiveExecution";
import { useLiveSession } from "./ConnectSessionProvider";

/** Historical events and current proposal reads are displayed separately. */
export function LiveOperations({ workspaceId, guardHash, executor }: { workspaceId: string; guardHash: string; executor: string }) {
  const { protectedFetch } = useLiveSession();
  const [view, setView] = useState<"queue" | "history">("queue");
  const [proposals, setProposals] = useState<HistoryProposal[]>([]);
  const [events, setEvents] = useState<HistoryPage["events"]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [complete, setComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const loading = useRef(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    generation.current++;
    controller.current?.abort();
    controller.current = null;
    loading.current = false;
    setProposals([]); setEvents([]); setCursor(undefined); setComplete(false); setBusy(false); setError(false);
    return () => {
      generation.current++;
      controller.current?.abort();
      controller.current = null;
      loading.current = false;
    };
  }, [workspaceId]);
  async function load() {
    if (loading.current || complete) return;
    loading.current = true; setBusy(true); setError(false);
    const token = generation.current;
    const activeController = new AbortController();
    controller.current = activeController;
    try {
      const response = await protectedFetch("/workspace/history", { method:"POST", credentials:"same-origin", cache:"no-store", headers:{"content-type":"application/json"}, body:JSON.stringify(cursor ? { cursor } : {}), signal:activeController.signal });
      if (response.status === 401) return;
      if (response.status === 400 && cursor && token === generation.current) {
        setProposals([]); setEvents([]); setCursor(undefined); setComplete(false);
      }
      if (!response.ok) throw new Error("History unavailable");
      const page = parseHistoryPage(await response.json(), workspaceId);
      if (token !== generation.current) return;
      setProposals(previous => {
        const combined = new Map(previous.map(proposal => [proposal.proposalId.toLowerCase(), proposal]));
        for (const proposal of page.proposals) combined.set(proposal.proposalId.toLowerCase(), proposal);
        return [...combined.values()];
      });
      setEvents(previous => [...previous, ...page.events]);
      setComplete(page.complete); setCursor(page.nextCursor);
    } catch { if (token === generation.current) setError(true); }
    finally {
      if (token === generation.current) {
        loading.current = false;
        controller.current = null;
        setBusy(false);
      }
    }
  }
  const queue = proposals.filter(p => p.status === "pending" && !p.expiredAtSnapshot && !p.staleAtSnapshot);
  const status = (p: HistoryProposal) => p.status === "executed" ? "Executed" : p.status === "cancelled" ? "Cancelled" : p.expiredAtSnapshot ? "Expired" : p.staleAtSnapshot ? "Stale" : p.quorumMet ? "Quorum met" : "Awaiting approvals";
  return <div className="operations-surface"><div className="page-title"><h1>Operations</h1><Link className="button" href={`/app/w/${workspaceId}/operations/new`}>New operation</Link></div>
    <nav className="tabs tabs-toolbar" aria-label="Operation views"><button type="button" aria-current={view === "queue" ? "page" : undefined} onClick={() => setView("queue")}>Queue</button><button type="button" aria-current={view === "history" ? "page" : undefined} onClick={() => setView("history")}>History</button></nav>
    {!complete && <p className="muted" role="status">{cursor === undefined ? "Load history to view operations." : "History scan is incomplete. Load more to continue."}</p>}
    {view === "queue" ? <section>{queue.length ? queue.map(p => <details className="live-proposal" key={p.proposalId}><summary><strong>{p.action.kindName}</strong> · {p.validApprovalCount} of {p.requiredApprovals} · {status(p)}</summary><dl className="dossier"><dt>Proposal</dt><dd><code>{p.proposalId}</code></dd><dt>Target</dt><dd><code>{p.action.target}</code></dd><dt>Account</dt><dd><code>{p.action.account}</code></dd><dt>Flag</dt><dd>{String(p.action.flag)}</dd></dl><Link className="text-link" href={`/app/w/${workspaceId}/operations/${encodeURIComponent(p.proposalId)}`}>Open operation</Link><LiveApproval proposalId={p.proposalId} guard={workspaceId} guardHash={guardHash} canApprove={!p.quorumMet} /><LiveExecution proposalId={p.proposalId} guard={workspaceId} executor={executor} canExecute={p.quorumMet} /></details>) : cursor === undefined ? null : <p className="muted">{complete ? "No operations in the queue." : "No queued operations found in scanned blocks."}</p>}</section>
      : <section>{proposals.filter(p => p.status !== "pending" || p.expiredAtSnapshot || p.staleAtSnapshot).map(p => <details className="live-proposal" key={p.proposalId}><summary><strong>{p.action.kindName}</strong> · {status(p)}</summary><p><code>{p.proposalId}</code></p><Link className="text-link" href={`/app/w/${workspaceId}/operations/${encodeURIComponent(p.proposalId)}`}>Open operation</Link><LiveApproval proposalId={p.proposalId} guard={workspaceId} guardHash={guardHash} canApprove={false} /><LiveExecution proposalId={p.proposalId} guard={workspaceId} executor={executor} canExecute={false} /></details>)}{events.length ? events.map((e, i) => <div className="simple-record" key={`${e.transactionHash}-${i}`}><strong>{e.eventName.replace(/([a-z])([A-Z])/g, "$1 $2")}</strong><span>Block {e.blockNumber}</span><code>{e.proposalId}</code><Link className="text-link" href={`/app/w/${workspaceId}/operations/${encodeURIComponent(e.proposalId)}`}>Open operation</Link></div>) : cursor === undefined ? null : <p className="muted">{complete ? "No operation history." : "No history found in scanned blocks."}</p>}</section>}
    {error && <p role="alert">Could not load history. Try again.</p>}
    {!complete && <button className="button secondary" type="button" disabled={busy} onClick={() => void load()}>{busy ? "Loading…" : error ? "Retry" : cursor === undefined ? "Load history" : "Load more"}</button>}
  </div>;
}

const actionTitle: Record<string, string> = {
  pause: "Pause target", unpause: "Unpause target", setEntry: "Update registry entry",
  registerPauseTarget: "Register pause target", registerRegistryTarget: "Register registry target",
  setThreshold: "Change threshold", addSigner: "Add signer", removeSigner: "Remove signer",
  replaceSigner: "Replace signer", cancel: "Cancel operation",
};

/** A direct session-protected read avoids paging through old history for a known proposal ID. */
export function LiveOperationDetail({ workspaceId, guardHash, executor, proposalId }: { workspaceId: string; guardHash: string; executor: string; proposalId: string }) {
  const { protectedFetch } = useLiveSession();
  const [proposal, setProposal] = useState<ProposalDetail | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    const token = ++generation.current;
    const controller = new AbortController();
    setProposal(null); setBusy(true); setError(false);
    if (!/^0x[0-9a-f]{64}$/i.test(proposalId)) { setBusy(false); setError(true); return () => controller.abort(); }
    void (async () => {
      try {
        const response = await protectedFetch("/workspace/proposal", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ proposalId }), signal: controller.signal });
        if (response.status === 401) return;
        if (!response.ok) throw new Error("Proposal unavailable");
        const parsed = parseProposalDetailResponse(await response.json(), proposalId);
        if (token === generation.current && !controller.signal.aborted) setProposal(parsed);
      } catch { if (token === generation.current && !controller.signal.aborted) setError(true); }
      finally { if (token === generation.current && !controller.signal.aborted) setBusy(false); }
    })();
    return () => { controller.abort(); generation.current++; };
  }, [workspaceId, proposalId, protectedFetch]);

  const active = !!proposal && proposal.status === "pending" && !proposal.expiredAtSnapshot && !proposal.staleAtSnapshot;
  const rows = proposal ? [
    { label: "Proposal", value: <code>{proposal.proposalId}</code> },
    { label: "Status", value: proposal.expiredAtSnapshot ? "Expired" : proposal.staleAtSnapshot ? "Stale policy" : proposal.status === "pending" ? "Pending" : proposal.status === "executed" ? "Executed" : "Cancelled" },
    { label: "Proposer", value: <code>{proposal.proposer}</code> },
    ...describeProposalAction(proposal.action).map(row => ({ label: row.label, value: row.label === "Action" ? actionTitle[row.value] ?? row.value : <code>{row.value}</code> })),
    { label: "Approvals", value: `${proposal.validApprovalCount} of ${proposal.requiredApprovals} required` },
    { label: "Policy epoch", value: proposal.policyEpoch },
    { label: "Nonce", value: proposal.nonce },
    { label: "Expiry (Unix seconds)", value: proposal.expiry },
    { label: "Read block", value: `${proposal.block.number} · ${proposal.block.hash}` },
  ] : [];

  return <div className="operations-surface"><div className="page-title"><h1>Operation</h1><Link className="text-link" href={`/app/w/${workspaceId}/operations`}>Back to operations</Link></div>
    {busy ? <p className="muted" role="status">Loading operation…</p> : error || !proposal ? <section className="center-state"><h2>Operation unavailable</h2><p className="muted">This operation could not be verified for the current workspace.</p><Link className="button secondary" href={`/app/w/${workspaceId}/operations`}>Back to operations</Link></section> : <>
      <dl className="dossier review-dossier">{rows.map((row, index) => <Fragment key={`${row.label}-${index}`}><dt>{row.label}</dt><dd>{row.value}</dd></Fragment>)}</dl>
      {proposal.status === "pending" && <p className="muted">{proposal.expiredAtSnapshot ? "This proposal has expired." : proposal.staleAtSnapshot ? "This proposal uses a stale policy." : proposal.quorumMet ? "Quorum is met. Execution still requires a wallet authorization window." : "Further independent approvals are required before execution."}</p>}
      <LiveApproval proposalId={proposal.proposalId} guard={workspaceId} guardHash={guardHash} canApprove={active && !proposal.quorumMet} />
      <LiveExecution proposalId={proposal.proposalId} guard={workspaceId} executor={executor} canExecute={active && proposal.quorumMet} />
    </>}
  </div>;
}
