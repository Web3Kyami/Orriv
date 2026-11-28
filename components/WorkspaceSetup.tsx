"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  validateContractAddress,
  type ContractTarget,
} from "../frontend/contract-input";
import { validateWorkspaceName } from "../frontend/workspace-input";
import "./workspace-setup.css";

export type WorkspaceSetupDraft = {
  name: string;
  contractAddress: string;
  signerId: string;
};

/** A real workspace identity returned by the caller's authorized creation/read path. */
export type CreatedWorkspace = {
  workspaceId: string;
  workspaceName: string;
};

export type WorkspaceSetupSigner = {
  id: string;
  label: string;
};

export type WorkspaceCreateResult =
  | ({ status: "created" } & CreatedWorkspace)
  | { status: "not-created" }
  | { status: "unavailable" }
  | { status: "unknown" };

export type WorkspaceCreationReconciliation =
  | ({ status: "created" } & CreatedWorkspace)
  | { status: "not-created" }
  | { status: "unavailable" };

export type WorkspaceContractResult =
  | { status: "linked"; name?: string }
  | { status: "not-linked" }
  | { status: "incompatible" }
  | { status: "unavailable" };

export type WorkspaceSignerResult =
  | { status: "verified"; signerId: string }
  | { status: "unverified" }
  | { status: "unavailable" };

export type WorkspaceOpenResult =
  | { status: "opened" }
  | { status: "unavailable" }
  | { status: "failed" };

export type WorkspaceSetupProps = {
  /** Non-secret account/network/authorization revision, never a credential. Changes invalidate requests and evidence. */
  requestScope: string;
  initialDraft?: Partial<WorkspaceSetupDraft>;
  initialDraftScope?: string;
  initialCreatedWorkspace?: CreatedWorkspace;
  initialCreatedWorkspaceScope?: string;
  existingTargets?: readonly ContractTarget[];
  registeredSigners?: readonly WorkspaceSetupSigner[];
  onDraftChange?: (draft: WorkspaceSetupDraft) => void;
  onCreate?: (name: string, signal: AbortSignal, requestScope: string) => Promise<WorkspaceCreateResult>;
  onReconcileCreation?: (
    name: string,
    signal: AbortSignal,
    requestScope: string,
  ) => Promise<WorkspaceCreationReconciliation>;
  onCreated?: (workspace: CreatedWorkspace) => void;
  onVerifyContract?: (
    workspace: CreatedWorkspace,
    address: string,
    signal: AbortSignal,
    requestScope: string,
  ) => Promise<WorkspaceContractResult>;
  onCheckSignerStatus?: (
    workspace: CreatedWorkspace,
    signer: WorkspaceSetupSigner,
    signal: AbortSignal,
    requestScope: string,
  ) => Promise<WorkspaceSignerResult>;
  onOpenWorkspace?: (
    workspace: CreatedWorkspace,
    signal: AbortSignal,
    requestScope: string,
  ) => Promise<WorkspaceOpenResult>;
  onBack?: () => void;
  contractGuideHref?: string;
  signerGuideHref?: string;
};

const createErrors = {
  required: "Enter a workspace name.",
  unavailable: "Workspace creation is unavailable. Your name is still here; try again later.",
  notCreated: "The workspace was not created. It is safe to try again.",
  unknown: "The creation result is unknown. Check its status before trying again.",
  noReconcile: "The creation result is unknown, and its status cannot be checked here. Return to workspace selection before trying again.",
} as const;

const contractErrors: Partial<Record<WorkspaceContractResult["status"], string>> = {
  "not-linked": "Contract linkage was not confirmed. You can check again or skip this step.",
  incompatible: "This contract was not confirmed as compatible. You can check another address or skip this step.",
  unavailable: "Contract verification is unavailable. Your address is still here; try again later or skip this step.",
};

const signerErrors: Partial<Record<WorkspaceSignerResult["status"], string>> = {
  unverified: "This registered key was not verified. You can check again or skip this step.",
  unavailable: "Key status is unavailable. You can try again later or skip this step.",
};
const signerMismatchMessage = "The selected key could not be confirmed. You can check again or skip this step.";

const addressErrors = {
  required: "Enter a contract address.",
  format: "Enter a complete compatible contract address.",
  "already-linked": "This contract is already linked to this workspace.",
} as const;

export function WorkspaceSetup({
  requestScope,
  initialDraft,
  initialDraftScope,
  initialCreatedWorkspace,
  initialCreatedWorkspaceScope,
  existingTargets = [],
  registeredSigners = [],
  onDraftChange,
  onCreate,
  onReconcileCreation,
  onCreated,
  onVerifyContract,
  onCheckSignerStatus,
  onOpenWorkspace,
  onBack,
  contractGuideHref = "/developers",
  signerGuideHref = "/developers",
}: WorkspaceSetupProps) {
  const id = useId();
  const validInitialWorkspace = initialCreatedWorkspace?.workspaceId.trim() &&
      initialCreatedWorkspace.workspaceName.trim()
    ? {
        workspaceId: initialCreatedWorkspace.workspaceId.trim(),
        workspaceName: initialCreatedWorkspace.workspaceName.trim(),
      }
    : null;
  const scopeKey = requestScope.trim();
  const scopeValid = Boolean(scopeKey);
  const scopedInitialDraft = initialDraft && initialDraftScope?.trim() === scopeKey
    ? initialDraft
    : undefined;
  const suppliedWorkspace = validInitialWorkspace && initialCreatedWorkspaceScope?.trim() === scopeKey
    ? validInitialWorkspace
    : null;
  const emptyDraft: WorkspaceSetupDraft = { name: "", contractAddress: "", signerId: "" };
  const [draftRecord, setDraftRecord] = useState(() => ({
    scope: scopeKey,
    value: {
      name: suppliedWorkspace?.workspaceName ?? scopedInitialDraft?.name ?? "",
      contractAddress: scopedInitialDraft?.contractAddress ?? "",
      signerId: scopedInitialDraft?.signerId ?? "",
    },
  }));
  const draft = draftRecord.scope === scopeKey ? draftRecord.value : emptyDraft;
  const [workspaceRecord, setWorkspaceRecord] = useState(() => ({
    scope: scopeKey,
    value: scopeValid ? suppliedWorkspace : null,
  }));
  const workspace = scopeValid && workspaceRecord.scope === scopeKey ? workspaceRecord.value : null;
  const [step, setStep] = useState<0 | 1 | 2 | 3>(scopeValid && suppliedWorkspace ? 1 : 0);
  const content = useRef<HTMLDivElement>(null);
  const previousStep = useRef({ step, scope: scopeKey });
  const stepAnimation = useRef<Animation | null>(null);
  useEffect(() => {
    const previous = previousStep.current;
    if (previous.step !== step && previous.scope === scopeKey) {
      stepAnimation.current?.cancel();
      const heading = content.current?.querySelector("h1");
      if (heading instanceof HTMLElement) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const mobile = matchMedia("(max-width:599px)").matches;
        stepAnimation.current = content.current?.animate(mobile
          ? [{ opacity: 0.6, transform: `translateX(${step > previous.step ? 20 : -20}px)` }, { opacity: 1, transform: "translateX(0)" }]
          : [{ opacity: 0.6 }, { opacity: 1 }], { duration: mobile ? 240 : 150, easing: "cubic-bezier(.32,.72,0,1)" }) ?? null;
      }
    }
    previousStep.current = { step, scope: scopeKey };
  }, [step, scopeKey]);
  useEffect(() => () => stepAnimation.current?.cancel(), []);
  const [touched, setTouched] = useState(false);
  const [contractChecked, setContractChecked] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [creationRecord, setCreationRecord] = useState({ scope: scopeKey, value: false });
  const creationUnknown = creationRecord.scope === scopeKey && creationRecord.value;
  const sequence = useRef(0);
  const activeRequest = useRef<number | null>(null);
  const activeController = useRef<AbortController | null>(null);
  const initialWorkspaceKey = suppliedWorkspace ? `${suppliedWorkspace.workspaceId}\u0000${suppliedWorkspace.workspaceName}` : "";
  const previousIdentity = useRef({ scope: scopeKey, workspace: initialWorkspaceKey });

  const nameValidation = validateWorkspaceName(draft.name);
  const contractValidation = validateContractAddress(draft.contractAddress, existingTargets);
  const selectedSigner = registeredSigners.find((signer) => signer.id === draft.signerId);
  const targetSetKey = existingTargets.map((target) => `${target.address.toLowerCase()}:${target.name ?? ""}`).sort().join("\u0000");
  const signerSetKey = registeredSigners.map((signer) => `${signer.id}:${signer.label}`).sort().join("\u0000");
  const requestKey = JSON.stringify([scopeKey, initialWorkspaceKey, targetSetKey, signerSetKey]);
  const latestRequestKey = useRef(requestKey);
  latestRequestKey.current = requestKey;
  const [linkedContractEvidence, setLinkedContractEvidence] = useState({ key: requestKey, address: "" });
  const [verifiedSignerEvidence, setVerifiedSignerEvidence] = useState({ key: requestKey, signerId: "" });
  const linkedContract = linkedContractEvidence.key === requestKey ? linkedContractEvidence.address : "";
  const verifiedSignerId = verifiedSignerEvidence.key === requestKey ? verifiedSignerEvidence.signerId : "";
  const previousTargetSetKey = useRef(targetSetKey);
  const previousSignerSetKey = useRef(signerSetKey);
  const nameError = touched && !nameValidation.ok ? createErrors.required : "";
  const addressError = contractChecked && !contractValidation.ok
    ? addressErrors[contractValidation.reason]
    : "";
  const canCheckSigner = Boolean(selectedSigner);

  function setLinkedContract(address: string) {
    setLinkedContractEvidence({ key: requestKey, address });
  }

  function setVerifiedSignerId(signerId: string) {
    setVerifiedSignerEvidence({ key: requestKey, signerId });
  }

  useEffect(() => () => {
    sequence.current += 1;
    activeRequest.current = null;
    activeController.current?.abort();
    activeController.current = null;
  }, []);

  useEffect(() => {
    const previous = previousIdentity.current;
    if (previous.scope === scopeKey && previous.workspace === initialWorkspaceKey) return;
    previousIdentity.current = { scope: scopeKey, workspace: initialWorkspaceKey };
    const scopeChanged = previous.scope !== scopeKey;
    const workspaceChanged = previous.workspace !== initialWorkspaceKey;
    if (!scopeChanged && workspaceChanged && suppliedWorkspace &&
        workspace?.workspaceId === suppliedWorkspace.workspaceId) return;

    invalidateRequest();
    setLinkedContract("");
    setVerifiedSignerId("");
    setCreationUnknown(false);

    if (scopeChanged) {
      const suppliedInNewScope = scopeValid && suppliedWorkspace;
      setWorkspaceRecord({ scope: scopeKey, value: suppliedInNewScope ? suppliedWorkspace : null });
      const nextDraft = suppliedInNewScope
        ? { ...emptyDraft, name: suppliedWorkspace.workspaceName }
        : emptyDraft;
      setDraftRecord({ scope: scopeKey, value: nextDraft });
      setStep(suppliedInNewScope ? 1 : 0);
    } else if (workspaceChanged) {
      if (suppliedWorkspace && scopeValid) {
        setWorkspaceRecord({ scope: scopeKey, value: suppliedWorkspace });
        setDraftRecord((current) => ({
          scope: scopeKey,
          value: { ...(current.scope === scopeKey ? current.value : emptyDraft), name: suppliedWorkspace.workspaceName },
        }));
        setStep(1);
      } else {
        setWorkspaceRecord({ scope: scopeKey, value: null });
        setStep(0);
      }
    }
    setMessage(scopeValid ? "" : "Workspace access is unavailable. Setup actions are paused.");
  }, [scopeKey, initialWorkspaceKey, workspace?.workspaceId]);

  useEffect(() => {
    if (previousTargetSetKey.current === targetSetKey) return;
    previousTargetSetKey.current = targetSetKey;
    invalidateRequest();
    setLinkedContract("");
  }, [targetSetKey]);

  useEffect(() => {
    if (previousSignerSetKey.current === signerSetKey) return;
    previousSignerSetKey.current = signerSetKey;
    invalidateRequest();
    setVerifiedSignerId("");
  }, [signerSetKey]);

  function invalidateRequest() {
    sequence.current += 1;
    activeRequest.current = null;
    activeController.current?.abort();
    activeController.current = null;
    setBusy(false);
  }

  function setCreationUnknown(value: boolean) {
    setCreationRecord({ scope: scopeKey, value });
  }

  function updateDraft(next: WorkspaceSetupDraft) {
    invalidateRequest();
    setDraftRecord({ scope: scopeKey, value: next });
    onDraftChange?.(next);
    setMessage("");
  }

  function beginRequest() {
    const request = ++sequence.current;
    const controller = new AbortController();
    activeRequest.current = request;
    activeController.current = controller;
    setBusy(true);
    setMessage("");
    return { request, signal: controller.signal, scope: scopeKey, key: requestKey };
  }

  function isCurrent(operation: { request: number; signal: AbortSignal; scope: string; key: string }) {
    return activeRequest.current === operation.request &&
      !operation.signal.aborted && operation.scope === requestScope.trim() &&
      operation.key === latestRequestKey.current;
  }

  function finishRequest(operation: { request: number; signal: AbortSignal; scope: string; key: string }) {
    if (isCurrent(operation)) {
      activeRequest.current = null;
      activeController.current = null;
      setBusy(false);
    }
  }

  function acceptCreatedWorkspace(result: CreatedWorkspace) {
    const created = {
      workspaceId: result.workspaceId.trim(),
      workspaceName: result.workspaceName.trim(),
    };
    if (!created.workspaceId || !created.workspaceName) {
      setCreationUnknown(true);
      setMessage(onReconcileCreation ? createErrors.unknown : createErrors.noReconcile);
      return;
    }
    setWorkspaceRecord({ scope: scopeKey, value: created });
    const nextDraft = { ...draft, name: created.workspaceName };
    setDraftRecord({ scope: scopeKey, value: nextDraft });
    setCreationUnknown(false);
    setStep(1);
    setTouched(false);
    try {
      onDraftChange?.(nextDraft);
      onCreated?.(created);
    } catch {
      setMessage("Workspace created, but setup could not continue. Your workspace details are still here.");
    }
  }

  async function createWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activeRequest.current !== null) return;
    setTouched(true);
    const checked = validateWorkspaceName(draft.name);
    if (!checked.ok) return;
    if (!scopeValid) {
      setMessage("Workspace access is unavailable. Setup actions are paused.");
      return;
    }

    const operation = beginRequest();
    try {
      if (creationUnknown) {
        if (!onReconcileCreation) {
          setMessage(createErrors.noReconcile);
          return;
        }
        const reconciled = await onReconcileCreation(checked.name, operation.signal, operation.scope);
        if (!isCurrent(operation)) return;
        if (reconciled.status === "created") {
          acceptCreatedWorkspace(reconciled);
        } else if (reconciled.status === "not-created") {
          setCreationUnknown(false);
          setMessage(createErrors.notCreated);
        } else {
          setCreationUnknown(true);
          setMessage(createErrors.unknown);
        }
        return;
      }
      if (!onCreate) {
        setMessage(createErrors.unavailable);
        return;
      }

      const result = await onCreate(checked.name, operation.signal, operation.scope);
      if (!isCurrent(operation)) return;
      if (result.status === "created") {
        acceptCreatedWorkspace(result);
      } else if (result.status === "not-created") {
        setCreationUnknown(false);
        setMessage(createErrors.notCreated);
      } else {
        setCreationUnknown(true);
        setMessage(onReconcileCreation ? createErrors.unknown : createErrors.noReconcile);
      }
    } catch {
      if (isCurrent(operation)) {
        setCreationUnknown(true);
        setMessage(onReconcileCreation ? createErrors.unknown : createErrors.noReconcile);
      }
    } finally {
      finishRequest(operation);
    }
  }

  async function verifyContract(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activeRequest.current !== null) return;
    setContractChecked(true);
    const checked = validateContractAddress(draft.contractAddress, existingTargets);
    if (!checked.ok) return;
    if (!scopeValid) {
      setMessage("Workspace access is unavailable. Contract checks are paused.");
      return;
    }
    if (!workspace) {
      setMessage("Workspace creation is not confirmed. Return to workspace setup and try again.");
      return;
    }
    if (!onVerifyContract) {
      setMessage("Contract verification is unavailable. Your address is still here; try again later or skip this step.");
      return;
    }

    const operation = beginRequest();
    try {
      const result = await onVerifyContract(workspace, checked.address, operation.signal, operation.scope);
      if (!isCurrent(operation)) return;
      if (result.status === "linked") {
        setLinkedContract(checked.address);
        setContractChecked(true);
        setMessage("");
      } else {
        setLinkedContract("");
        setMessage(contractErrors[result.status] ?? "");
      }
    } catch {
      if (isCurrent(operation)) setMessage(contractErrors.unavailable ?? "");
    } finally {
      finishRequest(operation);
    }
  }

  async function checkSigner() {
    if (activeRequest.current !== null) return;
    if (!scopeValid) {
      setMessage("Workspace access is unavailable. Key checks are paused.");
      return;
    }
    if (!workspace || !selectedSigner) {
      setMessage("Choose a registered key provided by this workspace before checking its status.");
      return;
    }
    if (!onCheckSignerStatus) {
      setMessage(signerErrors.unavailable ?? "");
      return;
    }

    const expectedSignerId = selectedSigner.id;
    const operation = beginRequest();
    try {
      const result = await onCheckSignerStatus(workspace, selectedSigner, operation.signal, operation.scope);
      if (!isCurrent(operation)) return;
      if (result.status === "verified" && result.signerId === expectedSignerId &&
          registeredSigners.some((signer) => signer.id === result.signerId)) {
        setVerifiedSignerId(result.signerId);
        setMessage("");
      } else {
        setVerifiedSignerId("");
        setMessage(result.status === "verified" ? signerMismatchMessage : signerErrors[result.status] ?? signerErrors.unavailable ?? "");
      }
    } catch {
      if (isCurrent(operation)) setMessage(signerErrors.unavailable ?? "");
    } finally {
      finishRequest(operation);
    }
  }

  async function openWorkspace() {
    if (activeRequest.current !== null) return;
    if (!scopeValid) {
      setMessage("Workspace access is unavailable. Opening is paused.");
      return;
    }
    if (!workspace) {
      setMessage("Workspace creation is not confirmed. Your setup is still here.");
      return;
    }
    if (!onOpenWorkspace) {
      setMessage("Opening this workspace is unavailable. Your setup is still here; try again later.");
      return;
    }

    const operation = beginRequest();
    try {
      const result = await onOpenWorkspace(workspace, operation.signal, operation.scope);
      if (!isCurrent(operation)) return;
      if (result.status !== "opened") {
        setMessage(result.status === "unavailable"
          ? "Opening this workspace is unavailable. Your setup is still here; try again later."
          : "This workspace could not be opened. Your setup is still here; try again.");
      }
    } catch {
      if (isCurrent(operation)) {
        setMessage("This workspace could not be opened. Your setup is still here; try again.");
      }
    } finally {
      finishRequest(operation);
    }
  }

  function goTo(next: 0 | 1 | 2 | 3) {
    invalidateRequest();
    setMessage("");
    setStep(next);
  }

  function progress() {
    const labels = ["Workspace", "Contract", "Signers", "Review"];
    return (
      <ol className="workspace-setup-progress" aria-label="Workspace setup progress">
        {labels.map((label, index) => (
          <li key={label}>
            <span
              className={index <= step ? "is-complete" : ""}
              aria-current={index === step ? "step" : undefined}
              aria-label={`${label}${index === step ? ", current step" : index < step ? ", complete" : ", upcoming"}`}
            />
          </li>
        ))}
      </ol>
    );
  }

  const workspaceContextChanged = previousIdentity.current.scope !== scopeKey ||
    (previousIdentity.current.workspace !== initialWorkspaceKey &&
      workspace?.workspaceId !== suppliedWorkspace?.workspaceId);

  if (workspaceContextChanged || (step > 0 && !workspace)) {
    return (
      <main className="workspace-setup">
        <header className="workspace-setup-brand" aria-label="Orriv">
          <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
          <span>orriv</span>
        </header>
        <section className="workspace-setup-context-message" role="status">
          <h1>Workspace context changed</h1>
          <p>Setup is paused until the current workspace is confirmed.</p>
          {onBack ? <button className="button secondary" type="button" onClick={onBack}>Back</button> : null}
        </section>
      </main>
    );
  }

  return (
    <main className="workspace-setup">
      <header className="workspace-setup-brand" aria-label="Orriv">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        <span>orriv</span>
      </header>

      <div className="workspace-setup-content" ref={content}>
        {step === 2 ? (
          <button className="text-link workspace-setup-back-top" type="button" onClick={() => goTo(1)}>Back</button>
        ) : null}
        {progress()}

        {step === 0 ? (
          <section className="workspace-setup-step" aria-labelledby={`${id}-title`}>
            <h1 id={`${id}-title`}>Name your workspace</h1>
            <form className="workspace-setup-form" onSubmit={workspace ? (event) => { event.preventDefault(); goTo(1); } : createWorkspace} noValidate>
              <label htmlFor={`${id}-name`}>Workspace name</label>
              <input
                id={`${id}-name`}
                name="workspace-name"
                placeholder="Enter workspace name"
                value={draft.name}
                aria-invalid={Boolean(nameError)}
                aria-describedby={nameError ? `${id}-name-error` : undefined}
                disabled={busy || Boolean(workspace) || creationUnknown}
                readOnly={Boolean(workspace) || creationUnknown}
                onBlur={() => setTouched(true)}
                onChange={(event) => updateDraft({ ...draft, name: event.currentTarget.value })}
                autoComplete="organization"
              />
              {nameError ? <p id={`${id}-name-error`} className="workspace-setup-error" role="alert">{nameError}</p> : null}
              {!scopeValid ? <p className="workspace-setup-error" role="alert">Workspace access is unavailable. Setup actions are paused.</p> : null}
              {message ? <p className="workspace-setup-error" role="alert">{message}</p> : null}
              <div className="workspace-setup-actions">
                {workspace ? (
                  <button className="button" type="submit">Continue</button>
                ) : creationUnknown && onReconcileCreation ? (
                  <button className="button" type="submit" disabled={busy || !scopeValid}>
                    {busy ? "Checking status…" : "Check creation status"}
                  </button>
                ) : creationUnknown ? null : (
                  <button className="button" type="submit" disabled={busy || !scopeValid || !nameValidation.ok}>
                    {busy ? "Creating…" : "Create workspace"}
                  </button>
                )}
                {onBack ? <button className="button secondary" type="button" onClick={onBack} disabled={busy}>Back</button> : null}
              </div>
            </form>
          </section>
        ) : null}

        {step === 1 ? (
          <section className="workspace-setup-step" aria-labelledby={`${id}-title`}>
            <h1 id={`${id}-title`}>Link your first contract</h1>
            <p className="workspace-setup-description">Enter the address of a compatible Diana contract.</p>
            <form className="workspace-setup-form" onSubmit={verifyContract} noValidate>
              <label htmlFor={`${id}-address`}>Contract address</label>
              <input
                id={`${id}-address`}
                name="contract-address"
                type="text"
                inputMode="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="0x…"
                value={draft.contractAddress}
                aria-invalid={Boolean(addressError)}
                aria-describedby={addressError ? `${id}-address-error` : undefined}
                disabled={busy}
                onBlur={() => setContractChecked(true)}
                onChange={(event) => {
                  setLinkedContract("");
                  setContractChecked(false);
                  updateDraft({ ...draft, contractAddress: event.currentTarget.value });
                }}
              />
              {addressError ? <p id={`${id}-address-error`} className="workspace-setup-error" role="alert">{addressError}</p> : null}
              {!onVerifyContract ? <p className="workspace-setup-hint">Contract verification is unavailable.</p> : null}
              {message ? <p className="workspace-setup-error" role="alert">{message}</p> : null}
              <a className="text-link workspace-setup-guide" href={contractGuideHref}>Integration quickstart</a>
              <div className="workspace-setup-actions">
                <button className="button" type="submit" disabled={busy || !scopeValid || !contractValidation.ok || !onVerifyContract}>
                  {busy ? "Checking…" : "Verify contract"}
                </button>
                <button className="button secondary" type="button" onClick={() => goTo(2)} disabled={busy}>Skip for now</button>
              </div>
            </form>
          </section>
        ) : null}

        {step === 2 ? (
          <section className="workspace-setup-step" aria-labelledby={`${id}-title`}>
            <h1 id={`${id}-title`}>Set up independent signers</h1>
            <p className="workspace-setup-description">Register keys using the supported local signing method before granting eligibility.</p>
            <div className="workspace-setup-status-row">
              <span>Registered keys</span>
              <span className={verifiedSignerId ? "workspace-setup-status-verified" : "workspace-setup-status-pending"}>
                {verifiedSignerId ? "Verified" : "Not verified"}
              </span>
            </div>
            {registeredSigners.length > 0 ? (
              <div className="workspace-setup-form workspace-setup-signer-form">
                <label htmlFor={`${id}-signer`}>Registered key</label>
                <select
                  id={`${id}-signer`}
                  value={draft.signerId}
                  disabled={busy}
                  onChange={(event) => {
                    setVerifiedSignerId("");
                    updateDraft({ ...draft, signerId: event.currentTarget.value });
                  }}
                >
                  <option value="">Choose a registered key</option>
                  {registeredSigners.map((signer) => <option key={signer.id} value={signer.id}>{signer.label}</option>)}
                </select>
              </div>
            ) : (
              <p className="workspace-setup-hint">No registered keys are available to check.</p>
            )}
            <a className="text-link workspace-setup-guide" href={signerGuideHref}>Key setup instructions</a>
            {message ? <p className="workspace-setup-error" role="alert">{message}</p> : null}
            <div className="workspace-setup-actions">
              <button className="button" type="button" onClick={checkSigner} disabled={busy || !scopeValid || !canCheckSigner}>
                {busy ? "Checking…" : "Check key status"}
              </button>
              <button className="button secondary" type="button" onClick={() => goTo(3)} disabled={busy}>Skip for now</button>
            </div>
          </section>
        ) : null}

        {step === 3 ? (
          <section className="workspace-setup-step" aria-labelledby={`${id}-title`}>
            <h1 id={`${id}-title`}>Review your setup</h1>
            <dl className="workspace-setup-review">
              <div><dt>Workspace</dt><dd className="workspace-setup-status-verified">{workspace ? "Created" : "Not created"}</dd></div>
              <div>
                <dt>Contract</dt>
                <dd>{linkedContract ? "Linked" : "Not linked"}</dd>
              </div>
              <div>
                <dt>Independent signers</dt>
                <dd>{verifiedSignerId ? `Key verified: ${registeredSigners.find((signer) => signer.id === verifiedSignerId)?.label ?? "registered key"}` : "Not configured"}</dd>
              </div>
            </dl>
            {workspace ? <p className="workspace-setup-workspace-name">{workspace.workspaceName}</p> : null}
            {message ? <p className="workspace-setup-error" role="alert">{message}</p> : null}
            <div className="workspace-setup-actions">
              <button className="button" type="button" onClick={openWorkspace} disabled={busy || !scopeValid || !workspace}>
                {busy ? "Opening…" : "Open workspace"}
              </button>
              <button className="button secondary" type="button" onClick={() => goTo(2)} disabled={busy}>Back</button>
            </div>
          </section>
        ) : null}
      </div>
    </main>
  );
}
