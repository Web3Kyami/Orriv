"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import "./resource-state.css";

type WorkspaceReadAction = {
  label?: string;
  onActivate: () => void;
};

export type WorkspaceReadState =
  | {
      status: "loading";
      label: string;
      rows?: number;
      requestKey?: string | number;
    }
  | {
      status: "ready";
    }
  | {
      status: "empty";
      title: string;
      description?: string;
    }
  | {
      status: "unavailable";
      title: string;
      description: string;
      retry?: WorkspaceReadAction;
    }
  | {
      status: "stale";
      verifiedAt: { dateTime: string; label: string };
      refresh?: WorkspaceReadAction;
    };

export type ResourceStateViewProps =
  | {
      state: Extract<WorkspaceReadState, { status: "ready" | "stale" }>;
      children: ReactNode;
    }
  | {
      state: Exclude<WorkspaceReadState, { status: "ready" | "stale" }>;
      children?: ReactNode;
    };

function WorkspaceReadLoading({
  label,
  rows = 4,
}: {
  label: string;
  rows?: number;
}) {
  const [showSkeleton, setShowSkeleton] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setShowSkeleton(true), 1000);
    return () => window.clearTimeout(timer);
  }, []);

  const requestedRows = rows;
  const rowCount = Number.isFinite(requestedRows)
    ? Math.max(1, Math.min(6, Math.trunc(requestedRows)))
    : 4;

  return (
    <section
      className="workspace-read-state workspace-read-state-loading"
      aria-label={label}
      aria-busy="true"
    >
      <p className="workspace-read-state-label" role="status">
        {label}
      </p>
      {showSkeleton ? (
        <div className="workspace-read-skeleton" aria-hidden="true">
          {Array.from({ length: rowCount }, (_, index) => (
            <div className="workspace-read-skeleton-row" key={index}>
              <span />
              <span />
              <span />
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Presents workspace read results without treating missing or stale reads as
 * current. Callers must supply verifiedAt from the real read they are showing.
 * Stale children should be read-only data; action eligibility is unknown.
 */
export function ResourceStateView({
  state,
  children,
}: ResourceStateViewProps) {
  const titleId = useId();
  if (state.status === "ready") return <>{children}</>;

  if (state.status === "loading")
    return (
      <WorkspaceReadLoading
        key={state.requestKey ?? state.label}
        label={state.label}
        rows={state.rows}
      />
    );

  if (state.status === "stale") {
    const timestampIsValid =
      Number.isFinite(Date.parse(state.verifiedAt.dateTime)) &&
      state.verifiedAt.label.trim().length > 0;
    return (
      <section
        className="workspace-read-state workspace-read-state-stale"
        data-read-freshness="stale"
        aria-label="Last verified workspace data"
      >
        <div className="workspace-read-stale-notice" role="status">
          <p>
            Current status and action eligibility could not be confirmed.
          </p>
          {timestampIsValid ? (
            <p>
              Showing data last verified{" "}
              <time dateTime={state.verifiedAt.dateTime}>
                {state.verifiedAt.label}
              </time>
              .
            </p>
          ) : (
            <p>Last-verified time is unavailable.</p>
          )}
      {state.refresh ? (
            <button
              className="button secondary workspace-read-state-action"
              type="button"
              onClick={state.refresh.onActivate}
            >
              {state.refresh.label || "Check again"}
            </button>
          ) : null}
        </div>
        {children ? (
          <div className="workspace-read-stale-content">{children}</div>
        ) : null}
      </section>
    );
  }

  if (state.status === "unavailable") return (
    <section
      className="workspace-read-state workspace-read-state-centered is-unavailable"
      role="status"
      aria-labelledby={titleId}
    >
      <h2 id={titleId}>{state.title}</h2>
      <p>{state.description}</p>
      {state.retry ? (
        <button
          className="button workspace-read-state-action"
          type="button"
          onClick={state.retry.onActivate}
        >
          {state.retry.label || "Try again"}
        </button>
      ) : null}
    </section>
  );

  return (
    <section
      className="workspace-read-state workspace-read-state-centered is-empty"
      aria-labelledby={titleId}
    >
      <h2 id={titleId}>{state.title}</h2>
      {state.description ? <p>{state.description}</p> : null}
      {children ? (
        <div className="workspace-read-state-content">{children}</div>
      ) : null}
    </section>
  );
}
