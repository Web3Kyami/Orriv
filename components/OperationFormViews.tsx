"use client";

import type { FormEvent, ReactNode, Ref } from "react";
import { Fragment } from "react";

export type OperationFormOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type OperationReviewRow = {
  label: string;
  value: ReactNode;
};

export type OperationFieldsViewProps = {
  contract: string;
  contracts: readonly OperationFormOption[];
  operation: string;
  operations: readonly OperationFormOption[];
  expiry: string;
  expiryOptions: readonly OperationFormOption[];
  expiryRef: Ref<HTMLSelectElement>;
  expiryError: string;
  extraFields?: ReactNode;
  argumentsSummary: string;
  approvalsSummary: string;
  policySummary: string;
  currentState: string;
  currentStateTone: "amber" | "green" | "muted";
  requestedState: string;
  actions: ReactNode;
  onContractChange: (value: string) => void;
  onOperationChange: (value: string) => void;
  onExpiryChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onChange: () => void;
};

export function OperationFieldsView({
  contract,
  contracts,
  operation,
  operations,
  expiry,
  expiryOptions,
  expiryRef,
  expiryError,
  extraFields,
  argumentsSummary,
  approvalsSummary,
  policySummary,
  currentState,
  currentStateTone,
  requestedState,
  actions,
  onContractChange,
  onOperationChange,
  onExpiryChange,
  onSubmit,
  onChange,
}: OperationFieldsViewProps) {
  return (
    <div className="split proposal-layout">
      <form className="form-stack" onChange={onChange} onSubmit={onSubmit}>
        <label>
          Contract
          <select
            value={contract}
            onChange={(event) => onContractChange(event.currentTarget.value)}
          >
            {contracts.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Function
          <select
            value={operation}
            onChange={(event) => onOperationChange(event.currentTarget.value)}
          >
            {operations.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {extraFields}
        <label>
          Expiry
          <select
            ref={expiryRef}
            aria-invalid={expiryError === "Choose an expiry." || undefined}
            aria-describedby={expiryError === "Choose an expiry." ? "expiry-error" : undefined}
            value={expiry}
            onChange={(event) => onExpiryChange(event.currentTarget.value)}
          >
            {expiryOptions.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {expiryError ? (
          <p id="expiry-error" className="red" role="alert">
            {expiryError}
          </p>
        ) : null}
        <div className="simple-record">
          <span>Arguments</span>
          <span>{argumentsSummary}</span>
        </div>
        <p className="mobile-policy">{approvalsSummary}</p>
        <div className="actions">{actions}</div>
      </form>
      <section>
        <h2>Policy</h2>
        <p className="threshold">{policySummary}</p>
        <p className={currentStateTone}>Current state: {currentState}</p>
        <p className="guide-line">Requested state: {requestedState}</p>
      </section>
    </div>
  );
}

export function OperationReviewView({
  rows,
  technical,
  actions,
}: {
  rows: readonly OperationReviewRow[];
  technical?: ReactNode;
  actions: ReactNode;
}) {
  return (
    <>
      <dl className="dossier review-dossier">
        {rows.map((row, index) => (
          <Fragment key={`${row.label}-${index}`}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </Fragment>
        ))}
      </dl>
      {technical}
      <div className="actions review-actions">{actions}</div>
    </>
  );
}
