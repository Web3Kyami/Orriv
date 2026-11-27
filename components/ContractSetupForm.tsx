"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  validateContractAddress,
  type ContractTarget,
} from "../frontend/contract-input";
import "./contract-setup.css";

export type ContractVerificationResult =
  | { status: "verified"; name?: string }
  | { status: "invalid" }
  | { status: "not-linked" }
  | { status: "unavailable" }
  | { status: "already-linked"; name?: string };

export type ContractSetupFormProps = {
  existingTargets?: readonly ContractTarget[];
  onVerify?: (address: string) => Promise<ContractVerificationResult>;
  onVerified?: (target: { address: string; name?: string }) => void;
  onCancel: () => void;
  guideHref?: string;
  initialAddress?: string;
  onAddressChange?: (address: string) => void;
};

const localError = {
  required: "Enter a contract address.",
  format: "Enter a complete compatible contract address.",
  "already-linked": "This contract is already linked to your workspace.",
} as const;

const remoteMessage: Record<ContractVerificationResult["status"], string> = {
  verified: "",
  invalid: "This address is not a compatible contract.",
  "not-linked": "Authority linkage was not confirmed. Review the integration guide, then check again.",
  unavailable: "Contract verification is unavailable right now. Your address is still here; try again later.",
  "already-linked": "This contract is already linked to your workspace.",
};

export function ContractSetupForm({
  existingTargets = [],
  onVerify,
  onVerified,
  onCancel,
  guideHref = "/developers",
  initialAddress = "",
  onAddressChange,
}: ContractSetupFormProps) {
  const id = useId();
  const [address, setAddress] = useState(initialAddress);
  const [touched, setTouched] = useState(false);
  const [remoteError, setRemoteError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestSequence = useRef(0);
  const requestId = useRef(0);
  const validation = validateContractAddress(address, existingTargets);
  const localMessage = touched && !validation.ok ? localError[validation.reason] : "";
  const error = localMessage || remoteError;

  useEffect(() => () => { requestId.current = 0; }, []);

  function cancel() {
    requestId.current = 0;
    setBusy(false);
    onCancel();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestId.current !== 0) return;
    setTouched(true);
    setRemoteError("");
    const checked = validateContractAddress(address, existingTargets);
    if (!checked.ok) return;
    if (!onVerify) return;

    const currentRequest = ++requestSequence.current;
    requestId.current = currentRequest;
    setBusy(true);
    try {
      const result = await onVerify(checked.address);
      if (requestId.current !== currentRequest) return;
      if (result.status === "verified") {
        onVerified?.({ address: checked.address, name: result.name });
      } else {
        setRemoteError(remoteMessage[result.status]);
      }
    } catch {
      if (requestId.current === currentRequest) setRemoteError(remoteMessage.unavailable);
    } finally {
      if (requestId.current === currentRequest) {
        requestId.current = 0;
        setBusy(false);
      }
    }
  }

  const validAddress = validation.ok;
  return (
    <div className="contract-setup">
      <div className="contract-setup-heading">
        <button className="text-link back-link contract-back" type="button" onClick={cancel} aria-label="Back to contracts">
          <span className="contract-back-desktop">Back to contracts</span>
          <span className="contract-back-mobile">Back</span>
        </button>
        <h1>Add contract</h1>
      </div>

      <form className="contract-setup-form" onSubmit={submit} noValidate>
        <label htmlFor={`${id}-address`}>Contract address</label>
        <input
          id={`${id}-address`}
          name="contract-address"
          type="text"
          inputMode="text"
          autoComplete="off"
          spellCheck={false}
          placeholder="Enter compatible contract address"
          value={address}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
          disabled={busy}
          onChange={(event) => {
            const nextAddress = event.currentTarget.value;
            setAddress(nextAddress);
            onAddressChange?.(nextAddress);
            setRemoteError("");
          }}
          onBlur={() => setTouched(true)}
        />
        {error ? (
          <p id={`${id}-error`} className="contract-setup-error" role="alert">
            {error}
          </p>
        ) : null}
        <p id={`${id}-hint`} className="contract-setup-hint">
          {onVerify ? "Verification checks the contract and its authority linkage." : "Contract verification is unavailable."}
        </p>
        <div className="contract-setup-actions">
          <button
            className="button"
            type="submit"
            disabled={!onVerify || !validAddress || busy}
          >
            {busy ? "Checking…" : "Verify contract"}
          </button>
          <a className="text-link contract-guide" href={guideHref}>
            Integration quickstart
          </a>
        </div>
      </form>
    </div>
  );
}
