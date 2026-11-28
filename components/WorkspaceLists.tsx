"use client";

import Link from "next/link";
import "./workspace-lists.css";

export type WorkspaceStatusTone = "green" | "amber" | "blue" | "muted";

export type WorkspaceStatusLabel = {
  label: string;
  tone: WorkspaceStatusTone;
};

export type OperationListRecord = {
  id: string;
  href: string;
  title: string;
  contractName: string | null;
  acceptedApprovals: number | null;
  requiredApprovals: number | null;
  status: WorkspaceStatusLabel | null;
};

export type ContractListRecord = {
  id: string;
  href: string;
  name: string;
  authority: WorkspaceStatusLabel | null;
  state: WorkspaceStatusLabel | null;
  operationCount: number | null;
};

export type PolicyListRecord = {
  id: string;
  href: string;
  title: string;
  contractName: string | null;
  threshold: number | null;
  eligibleSigners: number | null;
};

export type SignerRecord = {
  id: string;
  label: string;
  eligibility: WorkspaceStatusLabel | null;
  keyReference: string | null;
  keyStatus: WorkspaceStatusLabel | null;
  eligibleOperations: string | null;
  acceptedApprovals: number | null;
};

function valueOrNotVerified(value: string | null): string {
  return value?.trim() ? value : "Not verified";
}

function countOrNotVerified(value: number | null): string {
  return Number.isSafeInteger(value) && value! >= 0
    ? String(value)
    : "Not verified";
}

function operationCountText(value: number | null): string {
  const count = countOrNotVerified(value);
  if (count === "Not verified") return count;
  return `${count} ${value === 1 ? "operation" : "operations"}`;
}

function approvalCountOrNotVerified(
  accepted: number | null,
  required: number | null,
): string {
  return Number.isSafeInteger(accepted) && accepted! >= 0 &&
    Number.isSafeInteger(required) && required! > 0
    ? `${accepted} of ${required}`
    : "Not verified";
}

function statusClass(status: WorkspaceStatusLabel | null): string {
  return status?.label?.trim() ? status.tone : "muted";
}

function statusText(status: WorkspaceStatusLabel | null): string {
  return status ? valueOrNotVerified(status.label) : "Not verified";
}

export function OperationRows({
  rows,
  onOpen,
}: {
  rows: readonly OperationListRecord[];
  onOpen?: (id: string) => void;
}) {
  return (
    <div className="records">
      <div className="record-head" aria-hidden="true">
        <span>Operation</span>
        <span>Contract</span>
        <span className="count">Approvals</span>
        <span>Status</span>
        <span />
      </div>
      {rows.map((row) => {
        const approvals = approvalCountOrNotVerified(
          row.acceptedApprovals,
          row.requiredApprovals,
        );
        return (
          <Link
            className="record"
            key={row.id}
            href={row.href}
            onClick={() => onOpen?.(row.id)}
          >
            <div>
              <strong>{row.title}</strong>
              <span className="mobile-meta">
                {valueOrNotVerified(row.contractName)} · {approvals}
              </span>
            </div>
            <span className="desktop-cell">
              {valueOrNotVerified(row.contractName)}
            </span>
            <span className="count desktop-cell">{approvals}</span>
            <span
              className={`record-status ${statusClass(row.status)}`}
            >
              {statusText(row.status)}
            </span>
            <img
              className="chevron"
              src="/icons/caret-right.svg"
              alt=""
              width="18"
              height="18"
            />
          </Link>
        );
      })}
    </div>
  );
}

export function ContractRows({
  rows,
  onOpen,
}: {
  rows: readonly ContractListRecord[];
  onOpen?: (id: string) => void;
}) {
  return (
    <div className="records contract-records">
      <div className="record-head" aria-hidden="true">
        <span>Contract</span>
        <span>Authority</span>
        <span>State</span>
        <span>Operations</span>
        <span />
      </div>
      {rows.map((row) => (
        <Link
          className="record"
          key={row.id}
          href={row.href}
          onClick={() => onOpen?.(row.id)}
        >
          <div>
            <strong>{row.name}</strong>
            <span className="mobile-meta">
              {statusText(row.state)} · {operationCountText(row.operationCount)}
            </span>
          </div>
          <span className={`desktop-cell ${statusClass(row.authority)}`}>
            {statusText(row.authority)}
          </span>
          <span className={`record-status mobile-authority ${statusClass(row.authority)}`}>
            {statusText(row.authority)}
          </span>
          <span className={`record-status desktop-cell ${statusClass(row.state)}`}>
            {statusText(row.state)}
          </span>
          <span className="desktop-cell">{countOrNotVerified(row.operationCount)}</span>
          <img
            className="chevron"
            src="/icons/caret-right.svg"
            alt=""
            width="18"
            height="18"
          />
        </Link>
      ))}
    </div>
  );
}

export function PolicyRows({
  rows,
  onOpen,
}: {
  rows: readonly PolicyListRecord[];
  onOpen?: (id: string) => void;
}) {
  return (
    <div className="records policy-records">
      <div className="record-head" aria-hidden="true">
        <span>Operation</span>
        <span>Contract</span>
        <span>Threshold</span>
        <span>Eligible signers</span>
        <span />
      </div>
      {rows.map((row) => {
        const threshold = Number.isSafeInteger(row.threshold) && row.threshold! > 0 && Number.isSafeInteger(row.eligibleSigners) && row.eligibleSigners! >= 0
          ? `${row.threshold} of ${row.eligibleSigners}`
          : "Not verified";
        return (
          <Link
            className="record"
            key={row.id}
            href={row.href}
            onClick={() => onOpen?.(row.id)}
          >
            <div>
              <strong>{row.title}</strong>
              <span className="mobile-meta">
                {valueOrNotVerified(row.contractName)}
              </span>
              <span className="policy-mobile-threshold">{threshold}</span>
            </div>
            <span className="desktop-cell">
              {valueOrNotVerified(row.contractName)}
            </span>
            <span className="desktop-cell">{threshold}</span>
            <span className="desktop-cell">
              {countOrNotVerified(row.eligibleSigners)}
            </span>
            <img
              className="chevron"
              src="/icons/caret-right.svg"
              width="18"
              height="18"
              alt=""
            />
          </Link>
        );
      })}
    </div>
  );
}

export function SignerRecords({
  rows,
  onOpen,
}: {
  rows: readonly SignerRecord[];
  onOpen?: (id: string) => void;
}) {
  return (
    <div className="workspace-signer-records">
      <div className="workspace-signer-head" aria-hidden="true">
        <span>Signer</span>
        <span>Key status</span>
        <span>Eligible operations</span>
        <span />
      </div>
      {rows.map((row) => (
        <details
          key={row.id}
          className="signer-record workspace-signer-record"
          onToggle={(event) => {
            if (event.currentTarget.open) onOpen?.(row.id);
          }}
        >
          <summary className="workspace-signer-summary">
            <strong>{valueOrNotVerified(row.label)}</strong>
            <span className={`workspace-signer-key-status ${statusClass(row.keyStatus)}`}>
              {statusText(row.keyStatus)}
            </span>
            <span className="workspace-signer-operations">
              {valueOrNotVerified(row.eligibleOperations)}
            </span>
            <span className="workspace-signer-view">View</span>
            <span className={`workspace-signer-mobile-meta ${statusClass(row.keyStatus)}`}>
              {statusText(row.keyStatus)} · {valueOrNotVerified(row.eligibleOperations)}
            </span>
          </summary>
          <dl className="dossier">
            <dt>Key reference</dt>
            <dd>
              {row.keyReference?.trim() ? (
                <code>{row.keyReference}</code>
              ) : (
                "Not verified"
              )}
            </dd>
            <dt>Key status</dt>
            <dd className={statusClass(row.keyStatus)}>
              {statusText(row.keyStatus)}
            </dd>
            <dt>Eligibility</dt>
            <dd className={statusClass(row.eligibility)}>
              {statusText(row.eligibility)}
            </dd>
            <dt>Eligible operations</dt>
            <dd>{valueOrNotVerified(row.eligibleOperations)}</dd>
            <dt>Accepted approvals</dt>
            <dd>{countOrNotVerified(row.acceptedApprovals)}</dd>
          </dl>
        </details>
      ))}
    </div>
  );
}
