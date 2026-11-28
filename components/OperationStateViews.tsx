"use client";

import { useEffect, useRef, useState } from "react";
import {
  executionPresentation,
  isTransactionHash,
  transactionExplorerHref,
  type ReceiptEvidence,
  type ReadbackEvidence,
} from "../frontend/execution-presentation";
import "./operation-states.css";

type ReadAction = (signal: AbortSignal) => void | Promise<void>;

function useStatusRequest(scope: string) {
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const request = useRef<{ scope: string; controller: AbortController } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ scope: string; text: string } | null>(null);
  useEffect(() => () => {
    if (request.current?.scope === scope) {
      request.current.controller.abort();
      request.current = null;
    }
  }, [scope]);
  async function run(action: ReadAction) {
    if (request.current?.scope === scope) return;
    request.current?.controller.abort();
    const controller = new AbortController();
    request.current = { scope, controller };
    setPending(scope);
    setFailure(null);
    try {
      await action(controller.signal);
    } catch {
      if (!controller.signal.aborted && activeScope.current === scope)
        setFailure({ scope, text: "Status could not be checked. Try again." });
    } finally {
      if (request.current?.controller === controller) {
        request.current = null;
        if (activeScope.current === scope) setPending(null);
      }
    }
  }
  function leave(action: () => void) {
    request.current?.controller.abort();
    request.current = null;
    setPending(null);
    setFailure(null);
    action();
  }
  return { busy: pending === scope, error: failure?.scope === scope ? failure.text : "", run, leave };
}

export type SubmissionStateViewProps = {
  operationId: string;
  requestScope: string;
  state: "pending" | "unknown" | "rejected";
  lastVerifiedTarget?: { value: string; verifiedAt: string; evidenceCheckedAt: string; operationId: string; requestScope: string };
  onCheckStatus?: ReadAction;
  onRefreshPrerequisites?: ReadAction;
  onBack?: () => void;
};

/** Unknown submission intentionally has no resubmit callback. */
export function SubmissionStateView({ operationId, requestScope, state, lastVerifiedTarget, onCheckStatus, onRefreshPrerequisites, onBack }: SubmissionStateViewProps) {
  const request = useStatusRequest(`${requestScope}:${operationId}`);
  const rejected = state === "rejected";
  const title = rejected ? "Execution failed" : state === "unknown" ? "Submission status unknown" : "Awaiting network confirmation";
  const action = operationId && requestScope ? (rejected ? onRefreshPrerequisites : onCheckStatus) : undefined;
  const verifiedAt = Date.parse(lastVerifiedTarget?.verifiedAt ?? "");
  const observedAt = Date.parse(lastVerifiedTarget?.evidenceCheckedAt ?? "");
  const knownTarget = lastVerifiedTarget?.value.trim() && lastVerifiedTarget.operationId === operationId && lastVerifiedTarget.requestScope === requestScope && Number.isFinite(verifiedAt) && Number.isFinite(observedAt) && verifiedAt <= observedAt;
  return (
    <section className="operation-state-panel" aria-busy={request.busy || undefined}>
      <div className="operation-state-message" role="status">
        <h2 className={rejected ? "red" : state === "pending" ? "blue" : "amber"}>{title}</h2>
        <p>{rejected ? "Recheck the contract state, approvals and authorization before retrying." : state === "unknown" ? "Check status before submitting this operation again." : "Do not submit the operation again while confirmation is pending."}</p>
      </div>
      {!rejected && <dl className="operation-state-facts">
        <dt>Target state</dt><dd>{knownTarget ? `Last verified: ${lastVerifiedTarget!.value}` : "Not verified"}</dd>
        <dt>Outcome</dt><dd>Not confirmed</dd>
      </dl>}
      <div className="actions">
        {action && <button className="button" disabled={request.busy} onClick={() => void request.run(action)}>{request.busy ? "Checking status…" : rejected ? "Refresh prerequisites" : "Refresh status"}</button>}
        {onBack && <button className="button secondary" onClick={() => request.leave(onBack)}>{rejected ? "Back to operation" : "Back to operations"}</button>}
      </div>
      {request.error && <p className="feedback" role="alert">{request.error}</p>}
    </section>
  );
}

export type ExecutionResultViewProps = {
  operationId: string;
  requestScope: string;
  receipt: ReceiptEvidence;
  readback: ReadbackEvidence;
  evidenceCheckedAt: string;
  explorerOrigin?: string;
  approvals?: { accepted: number; required: number };
  authorization?: "valid-at-execution" | "not-verified";
  activity?: readonly string[];
  onVerifyTarget?: ReadAction;
};

export function ExecutionResultView({ operationId, requestScope, receipt, readback, evidenceCheckedAt, explorerOrigin, approvals, authorization, activity, onVerifyTarget }: ExecutionResultViewProps) {
  const request = useStatusRequest(`${requestScope}:${operationId}`);
  const display = executionPresentation(operationId, receipt, readback, requestScope, Date.parse(evidenceCheckedAt));
  const verified = display.kind === "verified";
  const explorer = receipt.operationId === operationId && receipt.requestScope === requestScope
    ? transactionExplorerHref(receipt.transactionHash, receipt.explorerUrl, explorerOrigin)
    : undefined;
  const showHash = receipt.operationId === operationId && receipt.requestScope === requestScope && isTransactionHash(receipt.transactionHash);
  const targetValue = verified && readback.status === "verified" ? readback.value : display.target;
  const countValid = display.kind !== "stale" && approvals && Number.isInteger(approvals.accepted) && approvals.accepted >= 0 && Number.isInteger(approvals.required) && approvals.required > 0;
  return (
    <section className="execution-result-view" aria-busy={request.busy || undefined}>
      <p className="sr-only" role="status" aria-atomic="true">{display.outcome}</p>
      <h2 className={`execution-result-mobile-title ${verified ? "green" : "amber"}`}>{verified ? "Executed" : display.kind === "mismatch" ? "Target state does not match" : "Not verified"}</h2>
      <dl className="execution-result-facts">
        <dt className="execution-result-desktop">Transaction</dt><dd className={`execution-result-desktop ${display.transaction === "Confirmed" ? "green" : "muted"}`}>{display.transaction}</dd>
        <dt>Target state</dt><dd className={verified ? "green" : "amber"}><span className="execution-result-desktop">{display.target}</span><span className="execution-result-mobile">{targetValue}</span></dd>
        <dt className="execution-result-desktop">Outcome</dt><dd className={`execution-result-desktop ${verified ? "green" : ""}`}>{display.outcome}</dd>
        {countValid && <><dt className="execution-result-mobile">Independent approvals</dt><dd className="execution-result-mobile">{approvals.accepted} of {approvals.required} required</dd></>}
        {authorization && <><dt className="execution-result-mobile">Execution authorization</dt><dd className={`execution-result-mobile ${authorization === "valid-at-execution" && verified ? "green" : "muted"}`}>{authorization === "valid-at-execution" && verified ? "Valid at execution" : "Not verified"}</dd></>}
      </dl>
      {display.kind === "mismatch" && (readback.status === "mismatch" || readback.status === "verified") && <p className="execution-result-note">Expected: {readback.expected}</p>}
      {!verified && operationId && requestScope && onVerifyTarget && <div className="actions execution-result-actions"><button className="button" disabled={request.busy} onClick={() => void request.run(onVerifyTarget)}>{request.busy ? "Verifying target state…" : "Verify target state"}</button></div>}
      {verified && activity?.length ? <section className="execution-result-mobile execution-result-activity"><h2>Activity</h2>{activity.map((item, index) => <p key={index}>{item}</p>)}</section> : null}
      {verified && readback.status === "verified" && <p className="execution-result-note">Verified at <time dateTime={readback.verifiedAt}>{new Date(readback.verifiedAt).toISOString().replace("T", " ").replace(".000Z", " UTC")}</time></p>}
      <div className="execution-result-receipt">
        <div className="execution-result-mobile"><p className="muted">Transaction</p><p className={display.transaction === "Confirmed" ? "green" : "muted"}>{display.transaction}</p></div>
        {explorer && <a className="text-link" href={explorer} target="_blank" rel="noopener noreferrer">View transaction</a>}
        {showHash && <details className="technical"><summary>Transaction reference</summary><code>{receipt.transactionHash}</code></details>}
      </div>
      {request.error && <p className="feedback" role="alert">{request.error}</p>}
    </section>
  );
}

export type ApprovalReviewData = {
  operationId: string;
  requestScope: string;
  contractName: string;
  functionSignature: string;
  arguments: string;
  target: string;
  chainId: number;
  context: string;
  nonce: string;
  expiresAt: string;
  policyVersion: string;
  signingIdentity: string;
  canonicalBytes?: string;
};

export function ApprovalReviewView({ operationId, requestScope, review, status, onCheckApproval, onOpenInstructions, onBack }: {
  operationId: string;
  requestScope: string;
  review: ApprovalReviewData;
  status: "not-recorded" | "recorded" | "rejected" | "unavailable";
  onCheckApproval?: ReadAction;
  onOpenInstructions?: () => void;
  onBack?: () => void;
}) {
  const request = useStatusRequest(JSON.stringify([requestScope, operationId, review]));
  const current = Boolean(operationId && requestScope && review.operationId === operationId && review.requestScope === requestScope);
  const expiresAt = Date.parse(review.expiresAt);
  const [observedAt, setObservedAt] = useState<number | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      const currentTime = Date.now();
      setObservedAt(currentTime);
      const remaining = expiresAt - currentTime;
      if (Number.isFinite(remaining) && remaining > 0)
        timer = setTimeout(update, Math.min(remaining + 1, 2_147_483_647));
    }
    update();
    return () => clearTimeout(timer);
  }, [expiresAt, requestScope]);
  const complete = current && [review.contractName, review.functionSignature, review.arguments, review.target, review.context, review.nonce, review.policyVersion, review.signingIdentity].every((value) => typeof value === "string" && value.trim()) && Number.isSafeInteger(review.chainId) && review.chainId > 0 && Number.isFinite(expiresAt);
  const validBytes = typeof review.canonicalBytes === "string" && /^0x(?:[a-fA-F0-9]{2})+$/.test(review.canonicalBytes);
  const canCheck = complete && observedAt !== null && expiresAt > observedAt && validBytes;
  return (
    <section className="approval-review-view" aria-busy={request.busy || undefined}>
      {current ? <>
        <dl className="dossier approval-dossier">
          <dt>Contract</dt><dd>{review.contractName}</dd>
          <dt>Function</dt><dd><code>{review.functionSignature}</code></dd>
          <dt>Arguments</dt><dd>{review.arguments}</dd>
          <dt>Signing identity</dt><dd>{review.signingIdentity}</dd>
        </dl>
        <details className="technical"><summary>Exact action details</summary><dl className="dossier approval-dossier">
          <dt>Target</dt><dd><code>{review.target}</code></dd>
          <dt>Chain ID</dt><dd>{review.chainId}</dd>
          <dt>Context</dt><dd>{review.context}</dd>
          <dt>Nonce</dt><dd>{review.nonce}</dd>
          <dt>Expiry (UTC)</dt><dd>{Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString().replace("T", " ").replace(".000Z", " UTC") : "Not available"}</dd>
          <dt>Policy version</dt><dd>{review.policyVersion}</dd>
          <dt>Canonical bytes</dt><dd>{validBytes ? <code>{review.canonicalBytes}</code> : "Not available"}</dd>
        </dl></details>
        <p className="approval-review-instructions">Sign locally with the supported method. Never enter a private key here.</p>
        <p role="status" className={status === "recorded" && complete && validBytes ? "green" : "muted"}>{request.busy ? "Checking approval…" : status === "recorded" && complete && validBytes ? `Approval recorded${observedAt !== null && expiresAt <= observedAt ? ". Operation expired." : ""}` : observedAt === null ? "" : !canCheck ? "Approval details must be verified before checking approval." : status === "rejected" ? "Approval not recorded" : status === "unavailable" ? "Approval checking is unavailable." : ""}</p>
      </> : <p role="status" className="muted">Approval details are no longer current.</p>}
      <div className="actions approval-review-actions">
        {onCheckApproval && canCheck && status !== "recorded" && <button className="button" disabled={request.busy} onClick={() => { if (expiresAt > Date.now()) void request.run(onCheckApproval); else setObservedAt(Date.now()); }}>{request.busy ? "Checking approval…" : "Check approval"}</button>}
        {onBack && <button className="button secondary" onClick={() => request.leave(onBack)}>Back to operation</button>}
      </div>
      {current && onOpenInstructions && <button className="text-link" onClick={onOpenInstructions}>Local signing instructions</button>}
      {request.error && <p className="feedback" role="alert">{request.error}</p>}
    </section>
  );
}
