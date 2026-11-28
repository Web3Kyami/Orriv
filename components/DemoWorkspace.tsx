"use client";

import Link from "next/link";
import { containDialogFocus, openDialogElement, closeDialogElement } from "./dialog-focus";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { WorkspaceShell } from "./WorkspaceShell";
import { OperationRows, ContractRows, PolicyRows, SignerRecords } from "./WorkspaceLists";
import { WorkspaceSummary, ContractDetailsView } from "./WorkspaceDetails";
import { OperationFieldsView, OperationReviewView, type OperationReviewRow } from "./OperationFormViews";
import { PolicyChangeForm, AddSignerForm } from "./GovernanceForms";
import { ContractSetupForm } from "./ContractSetupForm";
import {
  createDemoSession,
  validateDemoSession,
  serializeDemoSession,
  proposeOperation,
  approveOperation,
  executeOperation,
  cancelOperation,
  getOperationQuorum,
  getEligibleSignerCount,
  getCandidateSignerKeys,
  type ProposalInput,
  type DemoSession,
  type DemoOperation,
  type DemoRole,
  type ContractId,
  type DemoAction,
  type TransitionResult,
} from "../frontend/demo-model";
import "./workspace.css";

const BASE = "/demo/w/northstar";
const KEY = "orriv:demo:v1";
const DRAFT_KEY = "orriv:demo:draft:v1";
const now = () => Math.floor(Date.now() / 1000);
const roles: Record<DemoRole, string> = {
  executor: "Execution account",
  "signer-a": "Signer A",
  "signer-b": "Signer B",
  "signer-c": "Signer C",
  "signer-d": "Signer D",
};
function title(action: DemoAction, contract: string) {
  const name = contract.startsWith("Application") ? "application" : "registry";
  return action === "revokeSigner" || action === "addSigner"
    ? "Change signer eligibility"
    : action === "pause"
      ? `Pause ${name}`
      : action === "unpause"
        ? `Unpause ${name}`
        : action === "updatePolicy"
          ? `Update ${name} policy`
          : "Update registry";
}
function opStatus(state: DemoSession, op: DemoOperation, time: number) {
  if (op.status !== "pending")
    return op.status[0].toUpperCase() + op.status.slice(1);
  if (op.expiresAt <= time) return "Expired";
  if (
    state.contracts.find((c) => c.id === op.contractId)?.policyVersion !==
    op.policyVersion
  )
    return "Stale";
  const threshold = getOperationQuorum(state, op.id)?.required ?? 3;
  return getOperationQuorum(state, op.id)?.met
    ? "Quorum met"
    : "Awaiting approvals";
}
function statusColor(status: string) {
  return status === "Executed"
    ? "green"
    : status === "Quorum met"
      ? "blue"
      : ["Expired", "Stale", "Cancelled"].includes(status)
        ? "muted"
        : "amber";
}
function switchTab(event: React.KeyboardEvent<HTMLElement>) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const links = Array.from(event.currentTarget.querySelectorAll("a"));
  const current = links.indexOf(document.activeElement as HTMLAnchorElement);
  if (current < 0) return;
  event.preventDefault();
  const target =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? links.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + links.length) %
          links.length;
  links[target].focus();
  links[target].click();
}
function ActionLink({
  to,
  children,
  secondary = false,
}: {
  to: string;
  children: ReactNode;
  secondary?: boolean;
}) {
  return (
    <Link
      className={`button${secondary ? " secondary" : ""}`}
      href={`${BASE}/${to}`}
    >
      {children}
    </Link>
  );
}
function PageTitle({
  children,
  action,
}: {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="page-title">
      <h1>{children}</h1>
      {action}
    </div>
  );
}
function Empty({
  title: heading,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="center-state">
      <h2>{heading}</h2>
      {children}
    </div>
  );
}
function Confirm({
  heading,
  description,
  action,
  onConfirm,
}: {
  heading: string;
  description: string;
  action: string;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className="button danger"
        onClick={() => openDialogElement(dialog.current)}
      >
        {action}
      </button>
      <dialog onCancel={(event) => { event.preventDefault(); closeDialogElement(event.currentTarget); }} onKeyDown={containDialogFocus} ref={dialog} className="confirm-dialog" aria-label={heading}>
        <h2>{heading}</h2>
        <p>{description}</p>
        <div className="actions">
          <button
            autoFocus
            className="button secondary"
            onClick={() => closeDialogElement(dialog.current)}
          >
            Keep {action === "Reset workspace" ? "workspace" : "operation"}
          </button>
          <button
            className="button danger"
            onClick={() => {
              onConfirm();
              closeDialogElement(dialog.current);
            }}
          >
            {action}
          </button>
        </div>
      </dialog>
    </>
  );
}

export function DemoWorkspace({ segments }: { segments: string[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const contentRef = useRef<HTMLDivElement>(null);
  const previousPath = useRef(pathname);
  const lastKeyboardNavigation = useRef(0);
  const operationReturn = useRef<{ id: string; href: string; scroll: number; row: string } | null>(null);
  const returningToList = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  const pendingApprovalFeedback = useRef<{ id: string; role: DemoRole } | null>(null);
  const pendingOutcomeFeedback = useRef(false);
  useEffect(() => {
    const track = (event: KeyboardEvent) => {
      if (["Enter", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        lastKeyboardNavigation.current = performance.now();
    };
    window.addEventListener("keydown", track, true);
    return () => window.removeEventListener("keydown", track, true);
  }, []);
  const routeAnimation = useRef<Animation | null>(null);
  useEffect(() => {
    if (previousPath.current !== pathname) {
      routeAnimation.current?.cancel();
      if (
        contentRef.current &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches &&
        performance.now() - lastKeyboardNavigation.current > 250
      ) {
        const mobile = matchMedia("(max-width:599px)").matches;
        const depth = pathname.split("/").length;
        const previousDepth = previousPath.current.split("/").length;
        const detail = depth > 5 || previousDepth > 5;
        const drill = mobile && detail;
        routeAnimation.current = contentRef.current.animate(
          drill
            ? [
                {
                  opacity: 0.6,
                  transform: `translateX(${depth > previousDepth ? 20 : -20}px)`,
                },
                { opacity: 1, transform: "translateX(0)" },
              ]
            : [{ opacity: 0.6 }, { opacity: 1 }],
          { duration: drill ? 240 : detail ? 150 : 120, easing: "cubic-bezier(.32,.72,0,1)" },
        );
      }
      previousPath.current = pathname;
      const approval = pendingApprovalFeedback.current;
      pendingApprovalFeedback.current = null;
      if (approval && pathname === `${BASE}/operations/${approval.id}` && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const row = Array.from(contentRef.current?.querySelectorAll<HTMLElement>("[data-approval-role]") ?? [])
          .find((element) => element.dataset.approvalRole === approval.role);
        row?.animate([{ backgroundColor: getComputedStyle(document.documentElement).getPropertyValue("--selection").trim() }, { backgroundColor: "transparent" }], { duration: 180, easing: "cubic-bezier(.32,.72,0,1)" });
      }
      if (returningToList.current && pathname === `${BASE}/operations`) {
        returningToList.current = false;
        const saved = operationReturn.current;
        requestAnimationFrame(() => {
          if (window.location.pathname !== `${BASE}/operations`) return;
          const row = Array.from(contentRef.current?.querySelectorAll<HTMLAnchorElement>("a.record") ?? [])
            .find((link) => link.getAttribute("href") === saved?.row);
          const target = row ?? contentRef.current?.querySelector("h1");
          if (target instanceof HTMLElement) {
            if (!row) target.tabIndex = -1;
            target.focus({ preventScroll: true });
          }
          window.scrollTo(0, saved?.scroll ?? 0);
        });
      }
    }
  }, [pathname]);
  const query = useSearchParams();
  const [state, setState] = useState<DemoSession | null>(null);
  useEffect(() => {
    if (!pendingOutcomeFeedback.current) return;
    pendingOutcomeFeedback.current = false;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
      contentRef.current?.querySelector("[data-operation-outcome]")?.animate([{ opacity: 0.6 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(.32,.72,0,1)" });
  }, [state]);
  const [role, setRole] = useState<DemoRole>("executor");
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState("");
  const [time, setTime] = useState(0);
  const [contractDraft, setContractDraft] = useState("");
  const page = segments[0] ?? "overview";
  const record = segments[1];
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(KEY);
      let initial: DemoSession;
      if (raw) {
        const restored = validateDemoSession(JSON.parse(raw));
        if (!restored.ok) {
          setStorageError(
            "Your saved workspace could not be opened. Reset it to continue.",
          );
          return;
        }
        initial = restored.state;
        sessionStorage.setItem(KEY, serializeDemoSession(initial));
      } else {
        initial = createDemoSession(crypto.randomUUID(), now());
        sessionStorage.setItem(KEY, serializeDemoSession(initial));
      }
      setState(initial);
      const addressDraft = sessionStorage.getItem(
        "orriv:demo:contract-draft:v1",
      );
      if (addressDraft && addressDraft.length <= 256)
        setContractDraft(addressDraft);
      const savedRole = sessionStorage.getItem(`${KEY}:role`);
      if (savedRole && initial.signers.some((s) => s.role === savedRole))
        setRole(savedRole as DemoRole);
    } catch {
      setStorageError(
        "Your workspace could not be saved in this browser. Allow session storage, then retry.",
      );
    }
  }, []);
  useEffect(() => {
    setTime(now());
    const timer = setInterval(() => setTime(now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setError("");
  }, [pathname]);
  function save(next: DemoSession) {
    try {
      sessionStorage.setItem(KEY, serializeDemoSession(next));
      setState(next);
      setStorageError("");
      return true;
    } catch {
      if (!state)
        setStorageError(
          "Your workspace could not be saved. Allow session storage, then retry.",
        );
      setError(
        "Changes could not be saved. Allow session storage, then try again.",
      );
      return false;
    }
  }
  function apply(result: TransitionResult<unknown>) {
    if (result.ok) {
      if (save(result.state)) {
        setError("");
        const changed = result.state.operations.find((operation) => {
          const before = state?.operations.find((item) => item.id === operation.id);
          return before && before.status !== operation.status && ["executed", "cancelled"].includes(operation.status);
        }) ?? result.state.operations.find((operation) => {
          const before = state?.operations.find((item) => item.id === operation.id);
          return before && before.approvals.length !== operation.approvals.length;
        });
        if (changed && ["executed", "cancelled"].includes(changed.status)) pendingOutcomeFeedback.current = true;
        if (changed) setAnnouncement(changed.status === "executed" ? "Target state changed." : changed.status === "cancelled" ? "Operation cancelled." : `${changed.approvals.length} of ${getOperationQuorum(result.state, changed.id)?.required ?? changed.requiredQuorum} approvals recorded.`);
      }
    } else { setAnnouncement(""); setError(result.reason); }
  }
  function reset() {
    operationReturn.current = null;
    returningToList.current = false;
    pendingApprovalFeedback.current = null;
    pendingOutcomeFeedback.current = false;
    setAnnouncement("");
    const seed = createDemoSession(crypto.randomUUID(), now());
    if (save(seed)) {
      setRole("executor");
      sessionStorage.setItem(`${KEY}:role`, "executor");
      sessionStorage.removeItem(DRAFT_KEY);
      sessionStorage.removeItem("orriv:demo:policy-draft:v1");
      sessionStorage.removeItem("orriv:demo:signer-draft:v1");
      sessionStorage.removeItem("orriv:demo:contract-draft:v1");
      setContractDraft("");
      setError("");
    }
  }
  function switchRole(next: string) {
    if (
      !Object.hasOwn(roles, next) ||
      (state && !state.signers.some((s) => s.role === next))
    )
      return;
    try {
      sessionStorage.setItem(`${KEY}:role`, next);
      setRole(next as DemoRole);
      setAnnouncement("");
      setError("");
    } catch {
      setError("The selected account could not be saved. Try again.");
    }
  }
  const focused = !!record;
  const active = page === "signers" ? "policies" : page;
  if (!state)
    return (
      <WorkspaceShell
        activeDestination={active}
        focused={focused}
        role={role}
        onRoleChange={switchRole}
      >
        <PageTitle>Workspace</PageTitle>
        {storageError ? (
          <Empty title="Workspace unavailable">
            <p>{storageError}</p>
            <div className="actions">
              <button className="button" onClick={reset}>
                Reset workspace
              </button>
              <button
                className="button secondary"
                onClick={() => location.reload()}
              >
                Retry
              </button>
            </div>
          </Empty>
        ) : (
          <div aria-busy="true" className="center-state">
            <p role="status">Opening workspace…</p>
          </div>
        )}
      </WorkspaceShell>
    );
  const current = state;
  const eligible = getEligibleSignerCount(current);
  const identityName = (id: DemoRole) =>
    current.signers.find((s) => s.role === id)?.label ?? roles[id];
  const signerReference = (op: DemoOperation) =>
    current.signers.find((s) => s.role === op.signerRole)
      ?.publicKeyFingerprint ??
    getCandidateSignerKeys(current).find((s) => s.role === op.signerRole)
      ?.publicKeyFingerprint ??
    "Key unavailable";
  function proposeFromForm(input: ProposalInput) {
    const result = proposeOperation(current, role, input, now());
    if (!result.ok) {
      setError(result.reason);
      return false;
    }
    if (!save(result.state)) return false;
    setError("");
    router.push(`${BASE}/operations/${result.operation.id}`);
    return true;
  }
  const contractName = (id: ContractId) =>
    current.contracts.find((c) => c.id === id)!.name;
  const threshold = (op: DemoOperation) =>
    getOperationQuorum(current, op.id)?.required ?? 3;
  const operationTitle = (op: DemoOperation) =>
    title(op.action, contractName(op.contractId));
  const status = (op: DemoOperation) => opStatus(current, op, time);
  const queue = current.operations.filter((op) =>
    ["Awaiting approvals", "Quorum met"].includes(status(op)),
  );
  const history = current.operations.filter(
    (op) => !["Awaiting approvals", "Quorum met"].includes(status(op)),
  );
  function operationRows(ops: DemoOperation[]) {
    return <OperationRows rows={ops.map((op) => ({
      id: op.id,
      href: `${BASE}/operations/${op.id}`,
      title: operationTitle(op),
      contractName: contractName(op.contractId),
      acceptedApprovals: op.approvals.length,
      requiredApprovals: threshold(op),
      status: { label: status(op), tone: statusColor(status(op)) },
    }))} onOpen={(id) => {
      operationReturn.current = pathname === `${BASE}/operations`
        ? { id, href: pathname + (query.size ? `?${query.toString()}` : ""), scroll: window.scrollY, row: `${BASE}/operations/${id}` }
        : null;
    }} />;
  }
  function overview() {
    return (
      <>
        <PageTitle
          action={<ActionLink to="operations/new">New operation</ActionLink>}
        >
          Overview
        </PageTitle>
        <WorkspaceSummary
          awaiting={queue.filter((op) => status(op) === "Awaiting approvals").length}
          quorumMet={queue.filter((op) => status(op) === "Quorum met").length}
          linkedContracts={current.contracts.length}
        />
        <section>
          <h2>Operations</h2>
          {queue.length ? (
            operationRows(queue)
          ) : (
            <Empty title="No operations in the queue">
              <ActionLink to="operations/new">New operation</ActionLink>
            </Empty>
          )}
        </section>
        <section>
          <h2>Contracts</h2>
          {current.contracts
            .slice()
            .reverse()
            .map((c) => (
              <Link
                key={c.id}
                href={`${BASE}/contracts/${c.id}`}
                className="simple-record"
              >
                <strong>{c.name}</strong>
                <span className={c.paused ? "amber" : "green"}>
                  {c.paused ? "Paused" : "Active"}
                </span>
              </Link>
            ))}
        </section>
      </>
    );
  }
  function operations() {
    const view = query.get("view") === "history" ? "history" : "queue";
    const requestedFilter = query.get("status") ?? "all";
    const all = view === "queue" ? queue : history;
    const options =
      view === "queue"
        ? ["Awaiting approvals", "Quorum met"]
        : ["Executed", "Cancelled", "Expired", "Stale"];
    const filter = options.includes(requestedFilter) ? requestedFilter : "all";
    const list = all.filter((op) => filter === "all" || status(op) === filter);
    return (
      <div className="operations-surface">
        <PageTitle
          action={<ActionLink to="operations/new">New operation</ActionLink>}
        >
          Operations
        </PageTitle>
        <div className="tabs-toolbar">
          <nav
            className="tabs"
            aria-label="Operation views"
            onKeyDown={switchTab}
          >
            <Link
              aria-current={view === "queue" ? "page" : undefined}
              href={`${BASE}/operations?view=queue`}
            >
              Queue
            </Link>
            <Link
              aria-current={view === "history" ? "page" : undefined}
              href={`${BASE}/operations?view=history`}
            >
              History
            </Link>
          </nav>
          <StatusFilter
            view={view}
            value={options.includes(filter) ? filter : "all"}
            options={options}
            onSelect={(value) =>
              router.replace(
                `${BASE}/operations?view=${view}&status=${encodeURIComponent(value)}`,
              )
            }
          />
        </div>
        {list.length ? (
          operationRows(list)
        ) : (
          <Empty
            title={
              filter !== "all"
                ? "No matching operations"
                : view === "queue"
                  ? "No operations in the queue"
                  : "No operation history"
            }
          >
            {filter !== "all" ? (
              <button
                className="button secondary"
                onClick={() =>
                  router.replace(`${BASE}/operations?view=${view}`)
                }
              >
                Clear filter
              </button>
            ) : view === "queue" ? (
              <ActionLink to="operations/new">New operation</ActionLink>
            ) : (
              <ActionLink to="operations" secondary>
                Back to queue
              </ActionLink>
            )}
          </Empty>
        )}
        {list.length > 0 && (
          <div className="tablet-new-operation">
            <ActionLink to="operations/new">New operation</ActionLink>
          </div>
        )}
      </div>
    );
  }
  function contracts() {
    if (record) {
      const c = current.contracts.find((c) => c.id === record);
      if (!c) return missing("Contract");
      return <ContractDetailsView
        name={c.name}
        backHref={`${BASE}/contracts`}
        action={<ActionLink to={`operations/new?contract=${c.id}`}>New operation</ActionLink>}
        authority={{ label: "Verified", tone: "green" }}
        state={{ label: c.paused ? "Paused" : "Active", tone: c.paused ? "amber" : "green" }}
        operations={current.policies.filter((p) => p.contractId === c.id).map((p) => ({
          id: p.action,
          label: title(p.action, c.name),
          quorum: `${p.threshold} of ${eligible} approvals`,
          proposeHref: `${BASE}/operations/new?contract=${c.id}&action=${p.action}`,
        }))}
        history={history.some((op) => op.contractId === c.id)
          ? operationRows(history.filter((op) => op.contractId === c.id))
          : <p className="muted">No completed operations.</p>}
      />;
    }
    return (
      <>
        <PageTitle
          action={<ActionLink to="contracts/new">Add contract</ActionLink>}
        >
          Contracts
        </PageTitle>
        <ContractRows rows={current.contracts.map((contract) => ({
          id: contract.id,
          href: `${BASE}/contracts/${contract.id}`,
          name: contract.name,
          authority: { label: "Verified", tone: "green" },
          state: { label: contract.paused ? "Paused" : "Active", tone: contract.paused ? "amber" : "green" },
          operationCount: current.operations.filter((op) => op.contractId === contract.id).length,
        }))} />
        <section>
          <h2>Integration</h2>
          <ActionLink to="developers" secondary>
            Developer quickstart
          </ActionLink>
        </section>
      </>
    );
  }
  function policies() {
    const signers = page === "signers";
    return (
      <div className="policies-surface">
        <PageTitle
          action={
            !signers ? (
              <ActionLink to="policies/change">
                Propose policy change
              </ActionLink>
            ) : (
              <ActionLink to="signers/new">Add signer</ActionLink>
            )
          }
        >
          Policies &amp; signers
        </PageTitle>
        <nav
          className="tabs tabs-toolbar"
          aria-label="Policies and signers"
          onKeyDown={switchTab}
        >
          <Link
            aria-current={!signers ? "page" : undefined}
            href={`${BASE}/policies`}
          >
            Policies
          </Link>
          <Link
            aria-current={signers ? "page" : undefined}
            href={`${BASE}/signers`}
          >
            Signers
          </Link>
        </nav>
        {signers ? (
          <SignerRecords rows={current.signers.filter((signer) => signer.role !== "executor").map((signer) => ({
            id: signer.id,
            label: signer.label,
            eligibility: { label: signer.active ? "Eligible" : "Revoked", tone: signer.active ? "green" : "muted" },
            keyReference: signer.publicKeyFingerprint,
            keyStatus: current.registeredKeyCatalog.includes(signer.publicKeyFingerprint) ? { label: "Registered", tone: "green" } : null,
            eligibleOperations: signer.active ? "All supported operations" : "None",
            acceptedApprovals: current.operations.reduce((count, operation) => count + operation.approvals.filter((approval) => approval.role === signer.role).length, 0),
          }))} />
        ) : (
          <PolicyRows rows={current.policies.map((policy) => ({
            id: `${policy.contractId}-${policy.action}`,
            href: `${BASE}/policies/change?contract=${policy.contractId}&operation=${policy.action}`,
            title: title(policy.action, contractName(policy.contractId)),
            contractName: contractName(policy.contractId),
            threshold: policy.threshold,
            eligibleSigners: eligible,
          }))} />
        )}
        <div className="mobile-policy-action">
          <ActionLink to={signers ? "signers/new" : "policies/change"}>
            Propose change
          </ActionLink>
        </div>
      </div>
    );
  }
  function missing(label: string) {
    return (
      <>
        <PageTitle>{label}</PageTitle>
        <Empty title={`${label} not found`}>
          <ActionLink to={page} secondary>
            Back to {page}
          </ActionLink>
        </Empty>
      </>
    );
  }
  function approvalReview() {
    const op = current.operations.find((op) => op.id === record);
    if (!op) return missing("Operation");
    const back = `${BASE}/operations/${op.id}`;
    const c = current.contracts.find((c) => c.id === op.contractId)!;
    return (
      <>
        <Link className="text-link back-link" href={back}>
          Back to operation
        </Link>
        <div className="task-title">
          <h1>Approve operation</h1>
        </div>
        <div className="split">
          <section>
            <h2>{operationTitle(op)}</h2>
            <dl className="dossier approval-dossier">
              <dt>Contract</dt>
              <dd>{c.name}</dd>
              <dt>Function</dt>
              <dd>
                <code>{op.action}()</code>
              </dd>
              <dt>Arguments</dt>
              <dd>
                {op.action === "updatePolicy"
                  ? `${op.policyAction}: ${op.requestedValue} of ${eligible}`
                  : op.action === "revokeSigner" || op.action === "addSigner"
                    ? `${op.signerName ?? identityName(op.signerRole!)} · ${signerReference(op)}`
                    : "None"}
              </dd>
              <dt>Requested state</dt>
              <dd>
                {op.action === "addSigner"
                  ? `${op.signerName} becomes eligible`
                  : op.action === "updatePolicy"
                    ? `${op.requestedValue} of ${eligible} approvals`
                    : op.action === "revokeSigner"
                      ? `${identityName(op.signerRole!)} no longer eligible`
                      : op.requestedValue
                        ? "Paused"
                        : "Active"}
              </dd>
              <dt>Policy</dt>
              <dd>
                {threshold(op)} of {eligible} eligible signers
              </dd>
              <dt>Signing identity</dt>
              <dd>{identityName(role)}</dd>
              <dt>Expiry</dt>
              <dd>
                {new Date(op.expiresAt * 1000)
                  .toISOString()
                  .replace("T", " ")
                  .replace(".000Z", " UTC")}
              </dd>
            </dl>
            <div className="actions review-actions">
              <button
                className="button"
                disabled={
                  role === "executor" ||
                  !current.signers.find((s) => s.role === role)?.active ||
                  op.approvals.some((a) => a.role === role) ||
                  !queue.includes(op)
                }
                onClick={() => {
                  const result = approveOperation(current, op.id, role, now());
                  if (result.ok) {
                    if (save(result.state)) {
                      pendingApprovalFeedback.current = { id: op.id, role };
                      setAnnouncement(`${op.approvals.length + 1} of ${threshold(op)} approvals recorded.`);
                      router.push(back);
                    }
                  } else setError(result.reason);
                }}
              >
                Approve operation
              </button>
              <Link className="button secondary" href={back}>
                Cancel
              </Link>
            </div>
            <p className="feedback" role="status">
              {error}
            </p>
          </section>
          <section>
            <h2>Exact action details</h2>
            <dl className="dossier">
              <dt>Operation ID</dt>
              <dd>
                <code>{op.id}</code>
              </dd>
              <dt>Context</dt>
              <dd>Northstar / {c.name}</dd>
              <dt>Nonce</dt>
              <dd>{op.nonce}</dd>
              <dt>Target</dt>
              <dd>
                <code>{op.contractId}</code>
              </dd>
              <dt>Policy version</dt>
              <dd>{op.policyVersion}</dd>
            </dl>
          </section>
        </div>
      </>
    );
  }
  async function copyExact(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setError("Copied.");
    } catch {
      setError("Could not copy. Select and copy the full identifier.");
    }
  }
  function operationDetail() {
    const op = current.operations.find((op) => op.id === record);
    if (!op) return missing("Operation");
    const c = current.contracts.find((c) => c.id === op.contractId)!;
    const st = status(op);
    const active = ["Awaiting approvals", "Quorum met"].includes(st);
    const scopeValid =
      role === "executor" &&
      op.expiresAt > time &&
      c.policyVersion === op.policyVersion &&
      ["pending", "executed"].includes(op.status);
    const approved = op.approvals.some((a) => a.role === role);
    const requested =
      op.action === "addSigner"
        ? `${op.signerName} becomes eligible`
        : op.action === "revokeSigner"
          ? `${identityName(op.signerRole!)} no longer eligible`
          : op.action === "updatePolicy"
            ? `${op.requestedValue} of ${eligible} approvals`
            : op.requestedValue
              ? "Paused"
              : "Active";
    return (
      <>
        <Link className="text-link back-link"
          href={operationReturn.current?.id === op.id ? operationReturn.current.href : `${BASE}/operations`}
          scroll={false}
          onClick={() => { returningToList.current = true; }}>
          Back to operations
        </Link>
        <div className="task-title">
          <h1>{operationTitle(op)}</h1>
          <p className="muted">{c.name}</p>
        </div>
        <div className="split">
          <div>
            <section>
              <h2>Action</h2>
              <dl className="dossier">
                <dt>Current state</dt>
                <dd className={c.paused ? "amber" : "green"}>
                  {op.action === "addSigner"
                    ? current.signers.some(
                        (s) => s.role === op.signerRole && s.active,
                      )
                      ? "Eligible"
                      : "Not eligible"
                    : op.action === "revokeSigner"
                      ? current.signers.find((s) => s.role === op.signerRole)
                          ?.active
                        ? "Eligible"
                        : "Revoked"
                      : op.action === "updatePolicy"
                        ? `${current.policies.find((p) => p.contractId === op.contractId && p.action === (op.policyAction ?? "pause"))?.threshold} of ${eligible} approvals`
                        : c.paused
                          ? "Paused"
                          : "Active"}
                </dd>
                <dt>Requested state</dt>
                <dd>{requested}</dd>
                <dt>Function</dt>
                <dd>
                  <code>
                    {op.action}(
                    {op.action === "updatePolicy"
                      ? String(op.requestedValue)
                      : ""}
                    )
                  </code>
                </dd>
                <dt>Policy</dt>
                <dd>
                  {op.action === "addSigner" || op.action === "revokeSigner"
                    ? "Workspace governance"
                    : c.name.startsWith("Application")
                    ? "Application control"
                    : "Registry control"}
                </dd>
              </dl>
              <details className="technical">
                <summary>Technical details</summary>
                <dl className="dossier">
                  <dt>Operation</dt>
                  <dd>
                    <code>{op.id}</code>{" "}
                    <button
                      className="text-link"
                      onClick={() => copyExact(op.id)}
                      aria-label="Copy operation ID"
                    >
                      Copy
                    </button>
                  </dd>
                  <dt>Nonce</dt>
                  <dd>{op.nonce}</dd>
                  <dt>Policy version</dt>
                  <dd>{op.policyVersion}</dd>
                  <dt>Expiry</dt>
                  <dd>
                    {new Date(op.expiresAt * 1000)
                      .toISOString()
                      .replace("T", " ")
                      .replace(".000Z", " UTC")}
                  </dd>
                  <dt>Target</dt>
                  <dd>
                    <code>{c.id}</code>
                  </dd>
                </dl>
              </details>
            </section>
            <section>
              <h2>Activity</h2>
              <ul className="activity">
                <li>
                  Proposal created · {identityName(op.proposer)}
                  <time>
                    {new Date(op.createdAt * 1000)
                      .toISOString()
                      .replace("T", " ")
                      .replace(".000Z", " UTC")}
                  </time>
                </li>
                {op.approvals.map((a) => (
                  <li key={a.role}>
                    {identityName(a.role)} approved
                    <time>
                      {new Date(a.at * 1000)
                        .toISOString()
                        .replace("T", " ")
                        .replace(".000Z", " UTC")}
                    </time>
                  </li>
                ))}
                {op.executedAt && (
                  <li>
                    Operation executed · Execution account
                    <time>
                      {new Date(op.executedAt * 1000)
                        .toISOString()
                        .replace("T", " ")
                        .replace(".000Z", " UTC")}
                    </time>
                  </li>
                )}
                {op.cancelledAt && (
                  <li>
                    Cancelled · {identityName(op.proposer)}
                    <time>
                      {new Date(op.cancelledAt * 1000)
                        .toISOString()
                        .replace("T", " ")
                        .replace(".000Z", " UTC")}
                    </time>
                  </li>
                )}
                {st === "Expired" && (
                  <li>
                    Expired
                    <time>
                      {new Date(op.expiresAt * 1000)
                        .toISOString()
                        .replace("T", " ")
                        .replace(".000Z", " UTC")}
                    </time>
                  </li>
                )}
                {op.invalidatedAt && (
                  <li>
                    Approvals invalidated
                    <time>
                      {new Date(op.invalidatedAt * 1000)
                        .toISOString()
                        .replace("T", " ")
                        .replace(".000Z", " UTC")}
                    </time>
                  </li>
                )}
              </ul>
            </section>
          </div>
          <div>
            <section>
              <h2>Independent approvals</h2>
              <p className="threshold">
                {op.approvals.length} of {threshold(op)} required
              </p>
              {current.signers
                .filter((s) => s.role !== "executor")
                .map((s) => {
                  const yes = op.approvals.some((a) => a.role === s.role);
                  return (
                    <div
                      key={s.role}
                      data-approval-role={s.role}
                      className={`approval-row${yes ? " accepted" : ""}`}
                    >
                      <span>{s.label}</span>
                      <span className={yes ? "green" : "muted"}>
                        {yes ? "Approved" : "Awaiting"}
                      </span>
                    </div>
                  );
                })}
              {role !== "executor" &&
                active &&
                (!current.signers.find((s) => s.role === role)?.active ? (
                  <p className="muted">
                    This identity is not eligible to approve.
                  </p>
                ) : approved ? (
                  <button className="button" disabled>
                    Approval recorded
                  </button>
                ) : (
                  <ActionLink to={`operations/${op.id}/approve`}>
                    Review approval
                  </ActionLink>
                ))}
            </section>
            <section className="execution">
              <div className="simple-record">
                <strong>Execution authorization</strong>
                <span className={scopeValid ? "green" : "muted"}>
                  {scopeValid
                    ? "Valid"
                    : role === "executor"
                      ? "Unavailable"
                      : "Execution account required"}
                </span>
              </div>
              <div className="simple-record">
                <strong>Outcome</strong>
                <span data-operation-outcome className={statusColor(st)}>
                  {st === "Executed"
                    ? "Target state changed"
                    : st === "Awaiting approvals" || st === "Quorum met"
                      ? "Not executed"
                      : st}
                </span>
              </div>
              {role === "executor" && (
                <div className="actions">
                  <button
                    className="button"
                    onClick={() =>
                      apply(executeOperation(current, op.id, role, now()))
                    }
                  >
                    {st === "Executed" ? "Attempt replay" : "Attempt execution"}
                  </button>
                  {active && op.approvals.length > 0 && (
                    <button
                      className="button secondary"
                      onClick={() => {
                        const altered = structuredClone(current);
                        altered.operations.find(
                          (item) => item.id === op.id,
                        )!.nonce += 1;
                        const result = executeOperation(
                          altered,
                          op.id,
                          role,
                          now(),
                        );
                        setError(
                          result.ok
                            ? "Unexpected action result. Reset this workspace before continuing."
                            : result.reason,
                        );
                      }}
                    >
                      Try altered action
                    </button>
                  )}
                </div>
              )}
              {active && role === op.proposer && (
                <div className="cancel-action">
                  <Confirm
                    heading="Cancel operation?"
                    description="This operation will be withdrawn. Its approvals will no longer allow execution."
                    action="Cancel operation"
                    onConfirm={() =>
                      apply(cancelOperation(current, op.id, role, now()))
                    }
                  />
                </div>
              )}
              <p className="feedback" role="status" style={error === "Copied." ? { color: "var(--green)" } : undefined}>
                {error}
              </p>
            </section>
          </div>
        </div>
      </>
    );
  }
  function settings() {
    return (
      <>
        <PageTitle>Settings</PageTitle>
        <div className="settings-content">
          <section>
            <h2>Workspace</h2>
            <dl className="dossier">
              <dt>Workspace name</dt>
              <dd>Northstar Protocol</dd>
            </dl>
            <Link className="button secondary" href="/">
              Exit demo
            </Link>
          </section>
          <section>
            <h2>Configuration</h2>
            <ActionLink to="contracts" secondary>
              Manage contracts
            </ActionLink>
            <ActionLink to="policies" secondary>
              Manage policies &amp; signers
            </ActionLink>
          </section>
          <section>
            <h2>Reset workspace</h2>
            <p className="muted">
              Restore the original workspace and remove your demo changes.
            </p>
            <Confirm
              heading="Reset workspace?"
              description="Your changes will be removed. The original workspace will be restored."
              action="Reset workspace"
              onConfirm={reset}
            />
          </section>
        </div>
      </>
    );
  }
  function developers() {
    return (
      <>
        <PageTitle>Developers</PageTitle>
        <section>
          <h2>Integration quickstart</h2>
          <ol className="integration-steps">
            <li>Deploy a compatible target</li>
            <li>Configure contract authority</li>
            <li>Register independent signers</li>
            <li>Verify protected operation</li>
          </ol>
          <Link className="button" href="/developers">
            Integration requirements
          </Link>
        </section>
        <section>
          <h2>Expected enforcement</h2>
          <p>Insufficient quorum: Refused</p>
          <p className="guide-line">All checks pass: Eligible to execute</p>
        </section>
      </>
    );
  }
  let content: ReactNode;
  if (page === "overview" && !record) content = overview();
  else if (page === "contracts" && record === "new")
    content = (
      <>
        <ContractSetupForm
          initialAddress={contractDraft}
          onAddressChange={(value) => {
            setContractDraft(value);
            try {
              sessionStorage.setItem("orriv:demo:contract-draft:v1", value);
            } catch {
              setError(
                "Your address draft could not be saved. Keep this page open while editing.",
              );
            }
          }}
          onCancel={() => router.push(`${BASE}/contracts`)}
          guideHref="/developers?returnTo=contracts/new"
        />
        <p className="feedback" role="status">
          {error}
        </p>
      </>
    );
  else if (page === "contracts") content = contracts();
  else if (page === "policies" && record === "change")
    content = (
      <PolicyChangeForm
        state={current}
        onPropose={proposeFromForm}
        error={error}
      />
    );
  else if (page === "signers" && record === "new")
    content = (
      <AddSignerForm
        state={current}
        onPropose={proposeFromForm}
        error={error}
      />
    );
  else if ((page === "policies" || page === "signers") && !record)
    content = policies();
  else if (page === "operations" && record === "new")
    content = (
      <OperationForm
        state={current}
        role={role}
        onSave={(result) => {
          if (result.ok) {
            if (save(result.state)) {
              sessionStorage.removeItem(DRAFT_KEY);
              setError("");
              router.push(`${BASE}/operations/${result.operation.id}`);
            }
          } else setError(result.reason);
        }}
        error={error}
      />
    );
  else if (page === "operations" && record && segments[2] === "approve")
    content = approvalReview();
  else if (page === "operations" && record) content = operationDetail();
  else if (page === "operations") content = operations();
  else if (page === "settings" && !record) content = settings();
  else if (page === "developers" && !record) content = developers();
  else
    content = (
      <>
        <PageTitle>Page unavailable</PageTitle>
        <Empty title="Page not found">
          <ActionLink to="overview" secondary>
            Back to overview
          </ActionLink>
        </Empty>
      </>
    );
  return (
    <WorkspaceShell
      activeDestination={active}
      focused={focused}
      role={role}
      onRoleChange={switchRole}
      roleOptions={current.signers.map((s) => ({ id: s.role, label: s.label }))}
      notice={
        !record && page !== "operations" && error ? (
          <p role="status" className="feedback">
            {error}
          </p>
        ) : undefined
      }
    >
      <p className="sr-only" role="status" aria-atomic="true">{announcement}</p>
      <div ref={contentRef} key={pathname} onChangeCapture={() => setError("")}>
        {content}
      </div>
    </WorkspaceShell>
  );
}

function OperationForm({
  state,
  role,
  onSave,
  error,
}: {
  state: DemoSession;
  role: DemoRole;
  onSave: (result: TransitionResult<{ operation: DemoOperation }>) => void;
  error: string;
}) {
  const query = useSearchParams();
  const eligible = getEligibleSignerCount(state);
  const [contract, setContract] = useState<ContractId>(
    query.get("contract") === "registry-contract"
      ? "registry-contract"
      : "pause-contract",
  );
  const [action, setAction] = useState<DemoAction>(
    (query.get("action") as DemoAction) || "unpause",
  );
  const [expiry, setExpiry] = useState("");
  const [signerRole, setSignerRole] = useState<Exclude<DemoRole, "executor">>(
    () =>
      (state.signers.find((s) => s.role === "signer-c" && s.active)?.role ??
        state.signers.find((s) => s.role !== "executor" && s.active)!
          .role) as Exclude<DemoRole, "executor">,
  );
  const [value, setValue] = useState("2");
  const [policyAction, setPolicyAction] = useState<DemoAction>("pause");
  const [review, setReview] = useState(false);
  const expiryInput = useRef<HTMLSelectElement>(null);
  const [validation, setValidation] = useState("");
  const supported = state.policies.filter((p) => p.contractId === contract);
  const selected =
    action === "revokeSigner"
      ? {
          contractId: contract,
          action: "revokeSigner" as DemoAction,
          threshold: state.currentGovernanceQuorum,
          version: state.contracts.find((c) => c.id === contract)!
            .policyVersion,
        }
      : (supported.find((p) => p.action === action) ?? supported[0]);
  const c = state.contracts.find((c) => c.id === contract)!;
  const required =
    selected.action === "revokeSigner"
      ? state.currentGovernanceQuorum
      : selected.action === "updatePolicy"
        ? Math.max(
            state.currentGovernanceQuorum,
            state.policies.find(
              (p) => p.contractId === contract && p.action === policyAction,
            )?.threshold ?? state.currentGovernanceQuorum,
          )
        : selected.threshold;
  const signerLabel = state.signers.find((signer) => signer.role === signerRole)?.label ?? roles[signerRole];
  const [exactExpiry, setExactExpiry] = useState(0);
  const [draftReady, setDraftReady] = useState(false);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(DRAFT_KEY);
      if (raw && !query.has("contract") && !query.has("action")) {
        const d = JSON.parse(raw);
        if (
          d.version === 1 &&
          ["pause-contract", "registry-contract"].includes(d.contract) &&
          ["pause", "unpause", "updatePolicy", "revokeSigner"].includes(
            d.action,
          ) &&
          ["", "60", "3600", "86400"].includes(d.expiry) &&
          ["1", "2", "3", "4"].includes(d.value) &&
          ["signer-a", "signer-b", "signer-c", "signer-d"].includes(
            d.signerRole,
          )
        ) {
          setContract(d.contract);
          setAction(d.action);
          setExpiry(d.expiry);
          setValue(
            Number(d.value) <= eligible
              ? d.value
              : String(Math.min(2, eligible)),
          );
          if (state.signers.some((s) => s.role === d.signerRole && s.active))
            setSignerRole(d.signerRole);
          if (["pause", "unpause"].includes(d.policyAction))
            setPolicyAction(d.policyAction);
        }
      }
    } catch {
      setValidation(
        "Your saved draft could not be opened. Choose the operation again.",
      );
    }
    setDraftReady(true);
  }, []);
  useEffect(() => {
    if (draftReady) {
      try {
        sessionStorage.setItem(
          DRAFT_KEY,
          JSON.stringify({
            version: 1,
            contract,
            action,
            expiry,
            value,
            signerRole,
            policyAction,
          }),
        );
      } catch {
        setValidation(
          "Your draft could not be saved. Allow session storage, then retry.",
        );
      }
    }
  }, [draftReady, contract, action, expiry, value, signerRole, policyAction]);
  function check(e: React.FormEvent) {
    e.preventDefault();
    if (!expiry) {
      setValidation("Choose an expiry.");
      return;
    }
    setValidation("");
    setExactExpiry(now() + Number(expiry));
    setReview(true);
  }
  const proposed: ProposalInputForForm = {
    contractId: contract,
    action: selected.action,
    expiresAt: exactExpiry,
    ...(selected.action === "updatePolicy"
      ? { value: Number(value), policyAction }
      : selected.action === "revokeSigner"
        ? { signerRole, value: false }
        : {}),
  };
  return (
    <>
      <Link className="text-link back-link" href={`${BASE}/operations`}>
        Back to operations
      </Link>
      <div className="task-title proposal-task-title">
        <h1>{review ? "Review operation" : "New operation"}</h1>
      </div>
      {review ? (
        <OperationReviewView
          rows={[
            { label: "Contract", value: c.name },
            { label: "Function", value: <code>{selected.action}()</code> },
            {
              label: "Arguments",
              value:
                selected.action === "updatePolicy"
                  ? `${policyAction}: ${value} of ${eligible} approvals`
                  : selected.action === "revokeSigner"
                    ? `Revoke ${signerLabel}`
                    : "None",
            },
            {
              label: "Current state",
              value:
                selected.action === "updatePolicy"
                  ? `${state.policies.find((p) => p.contractId === contract && p.action === policyAction)?.threshold} of ${eligible} approvals`
                  : selected.action === "revokeSigner"
                    ? "Eligible"
                    : c.paused
                      ? "Paused"
                      : "Active",
            },
            {
              label: "Requested state",
              value:
                selected.action === "updatePolicy"
                  ? `${value} of ${eligible} approvals`
                  : selected.action === "revokeSigner"
                    ? `${signerLabel} no longer eligible`
                    : selected.action === "pause"
                      ? "Paused"
                      : "Active",
            },
            { label: "Approvals required", value: `${required} of ${eligible}` },
            {
              label: "Expiry",
              value: new Date(exactExpiry * 1000)
                .toISOString()
                .replace("T", " ")
                .replace(".000Z", " UTC"),
            },
            { label: "Policy version", value: c.policyVersion },
          ] satisfies readonly OperationReviewRow[]}
          actions={
            <>
            <button
              className="button"
              onClick={() =>
                onSave(proposeOperation(state, role, proposed, now()))
              }
            >
              Create proposal
            </button>
            <button
              className="button secondary"
              onClick={() => { setReview(false); requestAnimationFrame(() => expiryInput.current?.focus()); }}
            >
              Back to edit
            </button>
            </>
          }
        />
      ) : (
        <OperationFieldsView
          contract={contract}
          contracts={state.contracts.slice().reverse().map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          operation={selected.action}
          operations={[
            ...supported.map((policy) => ({
              value: policy.action,
              label: title(policy.action, c.name),
            })),
            ...(contract === "registry-contract"
              ? [{ value: "revokeSigner", label: "Change signer eligibility" }]
              : []),
          ]}
          expiry={expiry}
          expiryOptions={[
            { value: "", label: "Select expiry" },
            { value: "60", label: "In 1 minute" },
            { value: "3600", label: "In 1 hour" },
            { value: "86400", label: "In 24 hours" },
          ]}
          expiryRef={expiryInput}
          expiryError={validation}
          extraFields={
            <>
              {selected.action === "revokeSigner" && (
                <label>
                  Revoke signer
                  <select
                    value={signerRole}
                    onChange={(event) =>
                      setSignerRole(event.currentTarget.value as typeof signerRole)
                    }
                  >
                    {state.signers
                      .filter((signer) => signer.role !== "executor" && signer.active)
                      .map((signer) => (
                        <option key={signer.role} value={signer.role}>
                          {signer.label}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {selected.action === "updatePolicy" && (
                <>
                  <label>
                    Affected operation
                    <select
                      value={policyAction}
                      onChange={(event) =>
                        setPolicyAction(event.currentTarget.value as DemoAction)
                      }
                    >
                      {state.policies
                        .filter(
                          (policy) =>
                            policy.contractId === contract &&
                            policy.action !== "updatePolicy",
                        )
                        .map((policy) => (
                          <option key={policy.action} value={policy.action}>
                            {title(policy.action, c.name)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    Required approvals
                    <select
                      value={value}
                      onChange={(event) => setValue(event.currentTarget.value)}
                    >
                      {Array.from({ length: eligible }, (_, index) => index + 1).map(
                        (count) => (
                          <option key={count} value={count}>
                            {count} of {eligible}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                </>
              )}
            </>
          }
          argumentsSummary={
            selected.action === "updatePolicy"
              ? `${value} of ${eligible} approvals`
              : "None"
          }
          approvalsSummary={`Requires ${required} of ${eligible} approvals`}
          policySummary={`${required} of ${eligible} approvals`}
          currentState={c.paused ? "Paused" : "Active"}
          currentStateTone={c.paused ? "amber" : "green"}
          requestedState={
            selected.action === "updatePolicy"
              ? `${value} of ${eligible} approvals`
              : selected.action === "revokeSigner"
                ? `${signerLabel} no longer eligible`
                : selected.action === "pause"
                  ? "Paused"
                  : "Active"
          }
          actions={
            <>
              <button className="button" type="submit" disabled={!expiry}>
                Review operation
              </button>
              <Link className="button secondary" href={`${BASE}/operations`}>
                Cancel
              </Link>
            </>
          }
          onContractChange={(value) => {
            const id = value as ContractId;
            setContract(id);
            setAction(
              state.policies.find((policy) => policy.contractId === id)!.action,
            );
          }}
          onOperationChange={(value) => setAction(value as DemoAction)}
          onExpiryChange={(value) => {
            setExpiry(value);
            setValidation("");
          }}
          onSubmit={check}
          onChange={() => setValidation("")}
        />
      )}
      <p className="feedback" role="status">
        {error}
      </p>
    </>
  );
}
type ProposalInputForForm = Parameters<typeof proposeOperation>[2];

function StatusFilter({
  view,
  value,
  options,
  onSelect,
}: {
  view: string;
  value: string;
  options: string[];
  onSelect: (value: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  function open() {
    const rect = trigger.current!.getBoundingClientRect();
    dialog.current!.style.setProperty(
      "--filter-left",
      `${Math.max(16, rect.right - 240)}px`,
    );
    dialog.current!.style.setProperty("--filter-top", `${rect.bottom + 8}px`);
    openDialogElement(dialog.current);
  }
  return (
    <>
      <button
        ref={trigger}
        className="button secondary filter-trigger"
        aria-haspopup="dialog"
        onClick={open}
      >
        <span className="filter-desktop-label">
          {value === "all" ? "All statuses" : value}
        </span>
        <span className="filter-mobile-label">
          {value === "all" ? "Filter" : value}
        </span>
      </button>
      <dialog
        ref={dialog}
        className="workspace-dialog status-filter-dialog"
        onKeyDown={containDialogFocus}
        onCancel={(event) => { event.preventDefault(); closeDialogElement(event.currentTarget); }}
        aria-label={`Filter ${view}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect();
            if (
              e.clientX < r.left ||
              e.clientX > r.right ||
              e.clientY < r.top ||
              e.clientY > r.bottom
            )
              closeDialogElement(dialog.current);
          }
        }}
      >
        <div className="filter-sheet-header">
          <h2>Filter {view}</h2>
          <button
            className="button secondary"
            onClick={() => closeDialogElement(dialog.current)}
          >
            Close
          </button>
        </div>
        <div className="filter-options">
          {["all", ...options].map((option) => (
            <button
              key={option}
              className="filter-option"
              aria-pressed={value === option}
              onClick={() => {
                onSelect(option);
                closeDialogElement(dialog.current);
              }}
            >
              {option === "all" ? "All statuses" : option}
              {option === value && <img src="/icons/check.svg" width="18" height="18" alt="" aria-hidden="true" />}
            </button>
          ))}
        </div>
      </dialog>
    </>
  );
}
