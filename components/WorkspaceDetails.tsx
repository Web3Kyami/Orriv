"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import type { WorkspaceStatusLabel } from "./WorkspaceLists";

function KnownStatus({ value }: { value: WorkspaceStatusLabel | null }) {
  const known = Boolean(value?.label?.trim());
  return <span className={known ? value!.tone : "muted"}>{known ? value!.label : "Not verified"}</span>;
}

export function WorkspaceSummary({ awaiting, quorumMet, linkedContracts }: {
  awaiting: number | null;
  quorumMet: number | null;
  linkedContracts: number | null;
}) {
  const count = (value: number | null) => Number.isSafeInteger(value) && value! >= 0 ? value : "Not verified";
  return <section className="workspace-summary"><h2>Workspace summary</h2><div className="summary">
    <div><strong>{count(awaiting)}</strong><span className={typeof count(awaiting) === "number" ? "amber" : "muted"}>Awaiting approvals</span></div>
    <div><strong>{count(quorumMet)}</strong><span className={typeof count(quorumMet) === "number" ? "blue" : "muted"}>Quorum met</span></div>
    <div className="linked-count"><strong>{count(linkedContracts)}</strong><span className={typeof count(linkedContracts) === "number" ? "green" : "muted"}>Linked contracts</span></div>
  </div></section>;
}

/** Display records only. Authority, state and operation eligibility are caller-owned facts. */
export function ContractDetailsView({ name, backHref, action, authority, state, operations, history, reference }: {
  name: string;
  backHref: string;
  action?: ReactNode;
  authority: WorkspaceStatusLabel | null;
  state: WorkspaceStatusLabel | null;
  operations: readonly { id: string; label: string; quorum: string | null; proposeHref?: string }[];
  history: ReactNode;
  reference?: { label: string; value: string };
}) {
  const [copyResult, setCopyResult] = useState<{ value: string; text: string; success: boolean } | null>(null);
  const currentReference = useRef(reference?.value);
  currentReference.current = reference?.value;
  async function copy() {
    const value = reference?.value;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      if (currentReference.current === value) setCopyResult({ value, text: "Copied.", success: true });
    } catch {
      if (currentReference.current === value) setCopyResult({ value, text: "Could not copy. Select and copy the full reference.", success: false });
    }
  }
  return <>
    <Link className="text-link back-link" href={backHref}>Back to contracts</Link>
    <div className="page-title"><h1>{name}</h1>{action}</div>
    <section><h2>Authority</h2><dl className="dossier">
      <dt>Authority linkage</dt><dd><KnownStatus value={authority} /></dd>
      <dt>Contract state</dt><dd><KnownStatus value={state} /></dd>
    </dl>
    {reference?.value && <details className="technical"><summary>{reference.label}</summary><code>{reference.value}</code>{" "}<button className="text-link contract-reference-copy" onClick={() => void copy()} aria-label={`Copy ${reference.label.toLowerCase()}`}>Copy</button>
      {copyResult?.value === reference.value && <p role="status" className={copyResult.success ? "green" : "red"}>{copyResult.text}</p>}
    </details>}
    </section>
    <section><h2>Supported operations</h2>{operations.length ? operations.map((operation) => <div className="simple-record" key={operation.id}>
      <div><strong>{operation.label}</strong><p className="muted">{operation.quorum ?? "Not verified"}</p></div>
      {operation.proposeHref && <Link className="button secondary" href={operation.proposeHref}>Propose</Link>}
    </div>) : <p className="muted">No supported operations are available.</p>}</section>
    <section><h2>History</h2>{history}</section>
  </>;
}
