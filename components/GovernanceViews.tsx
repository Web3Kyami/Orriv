"use client";

import { Fragment, useId, type FormEvent, type ReactNode } from "react";

export type GovernanceSelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type GovernanceReviewRow = {
  label: string;
  value: ReactNode;
};

export type PolicyFieldsViewProps = {
  contract: string;
  contracts: readonly GovernanceSelectOption[];
  operation: string;
  operations: readonly GovernanceSelectOption[];
  threshold: number;
  thresholds: readonly { value: number; disabled?: boolean }[];
  currentSummary: string;
  proposedSummary: string;
  currentComparison: string;
  proposedComparison: string;
  actions: ReactNode;
  onContractChange: (value: string) => void;
  onOperationChange: (value: string) => void;
  onThresholdChange: (value: number) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onChange: () => void;
};

export function PolicyFieldsView({
  contract,
  contracts,
  operation,
  operations,
  threshold,
  thresholds,
  currentSummary,
  proposedSummary,
  currentComparison,
  proposedComparison,
  actions,
  onContractChange,
  onOperationChange,
  onThresholdChange,
  onSubmit,
  onChange,
}: PolicyFieldsViewProps) {
  return (
    <div className="governance-grid">
      <form
        className="form-stack governance-form policy-change-form"
        onChange={onChange}
        onSubmit={onSubmit}
      >
        <label>
          Contract
          <select
            value={contract}
            onChange={(event) => onContractChange(event.currentTarget.value)}
          >
            {contracts.map((option) => (
              <option value={option.value} key={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Operation
          <select
            value={operation}
            onChange={(event) => onOperationChange(event.currentTarget.value)}
          >
            {operations.map((option) => (
              <option value={option.value} key={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Required approvals
          <select
            value={threshold}
            onChange={(event) => onThresholdChange(Number(event.currentTarget.value))}
          >
            {thresholds.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.value}
              </option>
            ))}
          </select>
        </label>
        <div className="governance-mobile-summary">
          <p>{currentSummary}</p>
          <p className="plum">{proposedSummary}</p>
        </div>
        <div className="actions">{actions}</div>
      </form>
      <aside className="governance-comparison">
        <section>
          <h2>Current policy</h2>
          <p>{currentComparison}</p>
        </section>
        <section>
          <h2>Proposed policy</h2>
          <p>{proposedComparison}</p>
        </section>
      </aside>
    </div>
  );
}

export type SignerFieldsViewProps = {
  identityName: string;
  registeredKey: string;
  candidates: readonly GovernanceSelectOption[];
  nameError: string;
  registrationNote: string;
  actions: ReactNode;
  onNameChange: (value: string) => void;
  onNameBlur: () => void;
  onRegisteredKeyChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onChange: () => void;
};

export function SignerFieldsView({
  identityName,
  registeredKey,
  candidates,
  nameError,
  registrationNote,
  actions,
  onNameChange,
  onNameBlur,
  onRegisteredKeyChange,
  onSubmit,
  onChange,
}: SignerFieldsViewProps) {
  const id = useId();
  return (
    <form
      onChange={onChange}
      className="form-stack governance-form signer-add-form"
      onSubmit={onSubmit}
    >
      <label>
        <span id={`${id}-identity-name-label`}>Identity name</span>
        <input
          aria-labelledby={`${id}-identity-name-label`}
          maxLength={64}
          value={identityName}
          aria-invalid={!!nameError}
          aria-describedby={nameError ? `${id}-identity-name-error` : undefined}
          onChange={(event) => onNameChange(event.currentTarget.value)}
          onBlur={onNameBlur}
        />
        {nameError ? (
          <span id={`${id}-identity-name-error`} className="red" role="alert">
            {nameError}
          </span>
        ) : null}
      </label>
      <label>
        Registered key
        <select
          value={registeredKey}
          onChange={(event) => onRegisteredKeyChange(event.currentTarget.value)}
        >
          <option value="">Select registered key</option>
          {candidates.map((candidate) => (
            <option
              key={candidate.value}
              value={candidate.value}
              disabled={candidate.disabled}
            >
              {candidate.label}
            </option>
          ))}
        </select>
      </label>
      <div className="actions signer-form-actions">{actions}</div>
      <p className="muted signer-registration-note">{registrationNote}</p>
    </form>
  );
}

export function GovernanceReviewView({
  rows,
  consequence,
  technical,
  actions,
}: {
  rows: readonly GovernanceReviewRow[];
  consequence: string;
  technical?: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className="governance-review-content">
      <dl className="dossier governance-review">
        {rows.map((row, index) => (
          <Fragment key={`${row.label}-${index}`}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </Fragment>
        ))}
      </dl>
      <p className="governance-consequence amber">{consequence}</p>
      {technical}
      <div className="actions">{actions}</div>
    </div>
  );
}
