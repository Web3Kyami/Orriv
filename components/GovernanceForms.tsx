"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  getCandidateSignerKeys,
  getEligibleSignerCount,
  getGovernanceProposalInput,
  type ContractId,
  type DemoAction,
  type DemoSession,
  type ProposalInput,
} from "../frontend/demo-model";
import {
  GovernanceReviewView,
  PolicyFieldsView,
  SignerFieldsView,
  type GovernanceReviewRow,
} from "./GovernanceViews";
import "./governance.css";

const BASE = "/demo/w/northstar";
const utc = (seconds: number) =>
  new Date(seconds * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", " UTC");
type FormProps = {
  state: DemoSession;
  onPropose: (input: ProposalInput) => boolean;
  error: string;
};
function actionName(action: DemoAction, contractName: string) {
  const name = contractName.startsWith("Application")
    ? "application"
    : "registry";
  return action === "pause"
    ? `Pause ${name}`
    : action === "unpause"
      ? `Unpause ${name}`
      : action === "updatePolicy"
        ? `Update ${name} policy`
        : "Change signer eligibility";
}
function ReviewTechnical({
  input,
  required,
}: {
  input: ProposalInput;
  required: number;
}) {
  return (
    <details className="technical">
      <summary>Technical details</summary>
      <dl className="dossier governance-review">
        <dt>Expiry (UTC)</dt>
        <dd>{utc(input.expiresAt)}</dd>
        <dt>Policy version</dt>
        <dd>{input.expectedPolicyVersion}</dd>
        <dt>Approvals required</dt>
        <dd>{required}</dd>
      </dl>
    </details>
  );
}

function suggestedThreshold(policy: { action: DemoAction; threshold: number }, eligible: number) {
  const minimum = policy.action === "updatePolicy" ? 2 : 1;
  const options = Array.from({ length: eligible }, (_, i) => i + 1)
    .filter((n) => n >= minimum && n !== policy.threshold);
  return options.includes(3) ? 3 : options[0] ?? policy.threshold;
}

export function PolicyChangeForm({ state, onPropose, error }: FormProps) {
  const query = useSearchParams();
  const requestedContract = query.get("contract");
  const initialContract =
    state.contracts.find((c) => c.id === requestedContract)?.id ??
    "pause-contract";
  const initialOperation =
    state.policies.find(
      (p) =>
        p.contractId === initialContract && p.action === query.get("operation"),
    )?.action ?? (initialContract === "pause-contract" ? "unpause" : "pause");
  const [contract, setContract] = useState<ContractId>(initialContract);
  const [operation, setOperation] = useState<DemoAction>(initialOperation);
  const eligible = getEligibleSignerCount(state);
  const [threshold, setThreshold] = useState(() => suggestedThreshold(state.policies.find((p) => p.contractId === initialContract && p.action === initialOperation)!, eligible));
  const [review, setReview] = useState<ProposalInput | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const [draftError, setDraftError] = useState("");
  const submitLock = useRef(false);
  const supported = state.policies.filter((p) => p.contractId === contract);
  const selected =
    supported.find((p) => p.action === operation) ?? supported[0];
  const target = state.contracts.find((c) => c.id === contract)!;
  const governance = state.policies.find(
    (p) => p.contractId === "registry-contract" && p.action === "updatePolicy",
  )!;
  const minimum = selected.action === "updatePolicy" ? 2 : 1;
  const valid =
    threshold >= minimum &&
    threshold <= eligible &&
    threshold !== selected.threshold;
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("orriv:demo:policy-draft:v1");
      if (raw && !query.has("contract") && !query.has("operation")) {
        const d = JSON.parse(raw);
        if (
          d.version === 1 &&
          state.contracts.some((c) => c.id === d.contract) &&
          state.policies.some(
            (p) => p.contractId === d.contract && p.action === d.operation,
          ) &&
          Number.isInteger(d.threshold)
        ) {
          setContract(d.contract);
          setOperation(d.operation);
          const policy = state.policies.find((p) => p.contractId === d.contract && p.action === d.operation)!;
          setThreshold(d.threshold >= (policy.action === "updatePolicy" ? 2 : 1) && d.threshold <= eligible ? d.threshold : suggestedThreshold(policy, eligible));
        }
      }
    } catch {
      setDraftError(
        "Your saved draft could not be opened. Choose the policy again.",
      );
    }
    setDraftReady(true);
  }, []);
  useEffect(() => {
    if (draftReady)
      try {
        sessionStorage.setItem(
          "orriv:demo:policy-draft:v1",
          JSON.stringify({
            version: 1,
            contract,
            operation: selected.action,
            threshold,
          }),
        );
      } catch {
        setDraftError(
          "Your draft could not be saved. Keep this page open while editing.",
        );
      }
  }, [draftReady, contract, selected.action, threshold]);
  function showReview(event: React.FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setReview(
      getGovernanceProposalInput(
        state,
        contract,
        selected.action,
        threshold,
        Math.floor(Date.now() / 1000) + 86400,
      ),
    );
  }
  function create() {
    if (!review || submitLock.current) return;
    submitLock.current = true;
    const ok = onPropose(review);
    if (ok) {
      setSubmitted(true);
      try {
        sessionStorage.removeItem("orriv:demo:policy-draft:v1");
      } catch {}
    } else submitLock.current = false;
  }
  const returnToEdit = () => {
    setReview(null);
    setSubmitted(false);
    submitLock.current = false;
  };
  return (
    <>
      <Link
        className="text-link back-link governance-back"
        href={`${BASE}/policies`}
        onClick={
          review
            ? (e) => {
                e.preventDefault();
                returnToEdit();
              }
            : undefined
        }
      >
        {review ? "Back to edit" : "Back to policies"}
      </Link>
      <div className="task-title governance-title">
        <h1>{review ? "Review policy change" : "Propose policy change"}</h1>
      </div>
      {review ? (
        <GovernanceReviewView
          rows={[
            { label: "Contract", value: target.name },
            { label: "Operation", value: actionName(selected.action, target.name) },
            { label: "Current threshold", value: `${selected.threshold} of ${eligible}` },
            { label: "Requested threshold", value: `${review.value} of ${eligible}` },
          ] satisfies readonly GovernanceReviewRow[]}
          consequence="Existing approvals may become invalid when the policy changes."
          technical={
            <ReviewTechnical
              input={review}
              required={Math.max(
                review.expectedGovernanceQuorum ?? 2,
                selected.threshold,
              )}
            />
          }
          actions={
            <button className="button" disabled={submitted} onClick={create}>
              Create proposal
            </button>
          }
        />
      ) : (
        <PolicyFieldsView
          contract={contract}
          contracts={state.contracts.slice().reverse().map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          operation={selected.action}
          operations={supported.map((item) => ({
            value: item.action,
            label: actionName(item.action, target.name),
          }))}
          threshold={threshold}
          thresholds={Array.from({ length: eligible }, (_, index) => ({
            value: index + 1,
            disabled: index + 1 < minimum,
          }))}
          currentSummary={`Current: ${selected.threshold} of ${eligible}`}
          proposedSummary={`Requested: ${threshold} of ${eligible}`}
          currentComparison={`${selected.threshold} of ${eligible} eligible signers`}
          proposedComparison={`${threshold} of ${eligible} eligible signers`}
          actions={
            <>
              <button className="button" type="submit" disabled={!valid}>
                Review policy change
              </button>
              <Link className="button secondary" href={`${BASE}/policies`}>
                Cancel
              </Link>
            </>
          }
          onContractChange={(value) => {
            const id = value as ContractId;
            setContract(id);
            const first = state.policies.find((p) => p.contractId === id)!;
            setOperation(first.action);
            setThreshold(suggestedThreshold(first, eligible));
          }}
          onOperationChange={(value) => {
            const action = value as DemoAction;
            setOperation(action);
            const policy = supported.find((item) => item.action === action)!;
            setThreshold(suggestedThreshold(policy, eligible));
          }}
          onThresholdChange={setThreshold}
          onSubmit={showReview}
          onChange={() => setDraftError("")}
        />
      )}
      <p className="feedback" role="status">
        {error || draftError}
      </p>
    </>
  );
}

export function AddSignerForm({ state, onPropose, error }: FormProps) {
  const candidates = getCandidateSignerKeys(state);
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [nameError, setNameError] = useState("");
  const [review, setReview] = useState<ProposalInput | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const submitLock = useRef(false);
  const [draftReady, setDraftReady] = useState(false);
  const [draftError, setDraftError] = useState("");
  const candidate = candidates.find((c) => c.role === key);
  const target = state.contracts.find((c) => c.id === "registry-contract")!;
  const governance = state.policies.find(
    (p) => p.contractId === target.id && p.action === "updatePolicy",
  )!;
  const valid =
    name.trim().length > 0 &&
    name.trim().length <= 64 &&
    !!candidate &&
    !state.signers.some(
      (s) => s.role!==candidate?.role && s.label.toLowerCase() === name.trim().toLowerCase(),
    );
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("orriv:demo:signer-draft:v1");
      if (raw) {
        const d = JSON.parse(raw);
        if (
          d.version === 1 &&
          typeof d.name === "string" &&
          d.name.length <= 64 &&
          typeof d.key === "string"
        ) {
          setName(d.name);
          setKey(d.key);
        }
      }
    } catch {
      setDraftError(
        "Your saved draft could not be opened. Choose the signer again.",
      );
    }
    setDraftReady(true);
  }, []);
  useEffect(() => {
    if (draftReady)
      try {
        sessionStorage.setItem(
          "orriv:demo:signer-draft:v1",
          JSON.stringify({ version: 1, name, key }),
        );
      } catch {
        setDraftError(
          "Your draft could not be saved. Keep this page open while editing.",
        );
      }
  }, [draftReady, name, key]);
  function validateName() {
    setNameError(
      !name.trim()
        ? "Enter an identity name."
        : state.signers.some(
              (s) => s.role!==candidate?.role && s.label.toLowerCase() === name.trim().toLowerCase(),
            )
          ? "This identity name is already in use."
          : "",
    );
  }
  function showReview(event: React.FormEvent) {
    event.preventDefault();
    validateName();
    if (!valid || !candidate) return;
    setReview({
      contractId: target.id,
      action: "addSigner",
      signerRole: candidate.role,
      signerName: name.trim(),
      expiresAt: Math.floor(Date.now() / 1000) + 86400,
      expectedPolicyVersion: target.policyVersion,
      expectedGovernanceQuorum: governance.threshold,
    });
  }
  function create() {
    if (!review || submitLock.current) return;
    submitLock.current = true;
    const ok = onPropose(review);
    if (ok) {
      setSubmitted(true);
      try {
        sessionStorage.removeItem("orriv:demo:signer-draft:v1");
      } catch {}
    } else submitLock.current = false;
  }
  const returnToEdit = () => {
    setReview(null);
    submitLock.current = false;
    setSubmitted(false);
  };
  if (!candidates.length)
    return (
      <>
        <div className="task-title governance-title">
          <h1>Add signer</h1>
        </div>
        <div className="center-state">
          <h2>No registered keys available</h2>
          <p>All available keys are already linked to this workspace.</p>
          <Link className="button secondary" href={`${BASE}/signers`}>
            Back to signers
          </Link>
        </div>
      </>
    );
  return (
    <>
      <Link
        className="text-link back-link governance-back"
        href={`${BASE}/signers`}
        onClick={
          review
            ? (e) => {
                e.preventDefault();
                returnToEdit();
              }
            : undefined
        }
      >
        {review ? "Back to edit" : "Back to signers"}
      </Link>
      <div className="task-title governance-title">
        <h1>{review ? "Review signer change" : "Add signer"}</h1>
      </div>
      {review ? (
        <GovernanceReviewView
          rows={[
            { label: "Registered identity", value: review.signerName },
            {
              label: "Registered key",
              value: <code>{candidate?.publicKeyFingerprint}</code>,
            },
            { label: "Change", value: "Add eligible signer" },
            { label: "Policy", value: "Workspace governance" },
          ] satisfies readonly GovernanceReviewRow[]}
          consequence="This change requires independent approvals."
          technical={
            <ReviewTechnical
              input={review}
              required={review.expectedGovernanceQuorum ?? 2}
            />
          }
          actions={
            <>
            <button className="button" disabled={submitted} onClick={create}>
              Create proposal
            </button>
            <Link className="button secondary" href={`${BASE}/signers`}>
              Cancel
            </Link>
            </>
          }
        />
      ) : (
        <SignerFieldsView
          identityName={name}
          registeredKey={key}
          candidates={candidates.map((candidate) => ({
            value: candidate.role,
            label: candidate.label,
          }))}
          nameError={nameError}
          registrationNote="Registration must be verified before eligibility changes."
          actions={
            <>
            <button className="button" type="submit" disabled={!valid}>
              Review signer change
            </button>
            <Link className="button secondary" href={`${BASE}/signers`}>
              Cancel
            </Link>
            </>
          }
          onNameChange={(value) => {
            setName(value);
            setNameError("");
          }}
          onNameBlur={validateName}
          onRegisteredKeyChange={setKey}
          onSubmit={showReview}
          onChange={() => setDraftError("")}
        />
      )}
      <p className="feedback" role="status">
        {error || draftError}
      </p>
    </>
  );
}
