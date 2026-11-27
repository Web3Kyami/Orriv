"use client";

import Image from "next/image";
import Link from "next/link";
import { containDialogFocus, openDialogElement, closeDialogElement } from "./dialog-focus";
import { useEffect, useRef, useState, type PropsWithChildren } from "react";
import "./shell.css";

const WORKSPACE = "/demo/w/northstar";

const destinations = [
  {
    id: "overview",
    label: "Overview",
    path: "overview",
    icon: "/icons/overview.svg",
    mobile: true,
  },
  {
    id: "contracts",
    label: "Contracts",
    path: "contracts",
    icon: "/icons/contracts.svg",
    mobile: true,
  },
  {
    id: "policies",
    label: "Policies & Signers",
    mobileLabel: "Policies",
    path: "policies",
    icon: "/icons/policies.svg",
    mobile: true,
  },
  {
    id: "operations",
    label: "Operations",
    path: "operations",
    icon: "/icons/operations.svg",
    mobile: true,
  },
  {
    id: "developers",
    label: "Developers",
    path: "developers",
    icon: "/icons/developers.svg",
    mobile: false,
  },
  {
    id: "settings",
    label: "Settings",
    path: "settings",
    icon: "/icons/settings.svg",
    mobile: false,
  },
] as const;

const mobileTabs = destinations.filter((item) => item.mobile);
const demoRoles = [
  { id: "executor", label: "Execution account" },
  { id: "signer-a", label: "Signer A" },
  { id: "signer-b", label: "Signer B" },
  { id: "signer-c", label: "Signer C" },
];

export type WorkspaceShellProps = PropsWithChildren<{
  activeDestination: string;
  focused: boolean;
  role: string;
  onRoleChange: (role: string) => void;
  notice?: React.ReactNode;
  roleOptions?: Array<{ id: string; label: string }>;
}>;

export function WorkspaceShell({
  activeDestination,
  focused,
  role,
  onRoleChange,
  notice,
  roleOptions = demoRoles,
  children,
}: WorkspaceShellProps) {
  const [dialog, setDialog] = useState<"more" | "role" | null>(null);
  const [dialogContent, setDialogContent] = useState<"more" | "role">("role");
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialogRef.current;
    if (!element) return;
    if (dialog && !element.open) openDialogElement(element);
    if (!dialog && element.open) closeDialogElement(element);
  }, [dialog]);

  const orderedRoles = [...roleOptions.filter((option) => option.id === "executor"), ...roleOptions.filter((option) => option.id !== "executor")];
  const selectedRole =
    roleOptions.find((item) => item.id === role)?.label ?? role;
  const currentDestination = activeDestination
    .toLowerCase()
    .split(/[/?#]/)
    .filter(Boolean)
    .at(-1);
  const normalizedDestination =
    currentDestination === "policies-and-signers"
      ? "policies"
      : currentDestination;
  const moreIsActive =
    normalizedDestination === "developers" ||
    normalizedDestination === "settings";

  function openDialog(next: "more" | "role", trigger?: HTMLElement) {
    if (next === "role" && trigger && dialogRef.current) {
      const rect = trigger.getBoundingClientRect();
      dialogRef.current.style.setProperty("--role-left", `${Math.max(8, Math.min(rect.left, window.innerWidth - 232))}px`);
      dialogRef.current.style.setProperty("--role-bottom", `${window.innerHeight - rect.top + 8}px`);
    }
    setDialogContent(next);
    setDialog(next);
  }

  function closeDialog() {
    closeDialogElement(dialogRef.current);
    setDialog(null);
  }

  function chooseRole(nextRole: string) {
    onRoleChange(nextRole);
    closeDialog();
  }

  const rolePicker = (
    <button
      className="workspace-role-button"
      type="button"
      title={selectedRole}
      aria-haspopup="dialog"
      aria-expanded={dialog === "role"}
      onClick={(event) => openDialog("role", event.currentTarget)}
    >
      <span className="workspace-role-copy">
        <span className="workspace-role-value">{selectedRole}</span>
      </span>
      <Image
        src="/icons/caret-down.svg"
        width={16}
        height={16}
        alt=""
        aria-hidden="true"
      />
    </button>
  );

  return (
    <div className={`workspace-shell${focused ? " is-focused" : ""}`}>
      <aside className="workspace-rail" aria-label="Workspace navigation">
        <Link
          className="workspace-brand"
          href={`${WORKSPACE}/overview`}
          aria-label="Orriv workspace overview"
        >
          <Image
            src="/orriv-mark-plum.svg"
            width={32}
            height={32}
            alt=""
            priority
          />
          <span>orriv</span>
        </Link>

        <div className="workspace-name">Northstar Protocol</div>

        <nav className="workspace-desktop-nav" aria-label="Main navigation">
          {destinations.map((item) => (
            <Link
              className="workspace-nav-link"
              href={`${WORKSPACE}/${item.path}`}
              key={item.id}
              aria-current={
                normalizedDestination === item.id ? "page" : undefined
              }
            >
              <Image
                src={item.icon}
                width={18}
                height={18}
                alt=""
                aria-hidden="true"
              />
              <span>{item.label}</span>
            </Link>
          ))}
        </nav>

        <div className="workspace-rail-bottom">{rolePicker}</div>
      </aside>

      <div className="workspace-stage">
        <header className="workspace-topbar">
          <div className="workspace-mobile-brand">
            <Link
              className="workspace-brand"
              href={`${WORKSPACE}/overview`}
              aria-label="Orriv workspace overview"
            >
              <Image
                src="/orriv-mark-plum.svg"
                width={32}
                height={32}
                alt=""
                priority
              />
              <span>orriv</span>
            </Link>
            {focused ? rolePicker : null}
          </div>
          <p className="workspace-simulation">
            Simulation · No on-chain transactions
          </p>
        </header>

        {notice ? <div className="workspace-notice">{notice}</div> : null}
        <main className="workspace-content">{children}</main>

        {!focused ? (
          <nav className="workspace-mobile-nav" aria-label="Main navigation">
            {mobileTabs.map((item) => (
              <Link
                className="workspace-mobile-tab"
                href={`${WORKSPACE}/${item.path}`}
                key={item.id}
                aria-current={
                  normalizedDestination === item.id ? "page" : undefined
                }
              >
                <span className="workspace-mobile-icon">
                  <Image
                    src={item.icon}
                    width={22}
                    height={22}
                    alt=""
                    aria-hidden="true"
                  />
                </span>
                <span>
                  {"mobileLabel" in item ? item.mobileLabel : item.label}
                </span>
              </Link>
            ))}
            <button
              className="workspace-mobile-tab"
              type="button"
              onClick={() => openDialog("more")}
              aria-haspopup="dialog"
              aria-current={moreIsActive ? "page" : undefined}
            >
              <span className="workspace-mobile-icon">
                <Image
                  src="/icons/more.svg"
                  width={22}
                  height={22}
                  alt=""
                  aria-hidden="true"
                />
              </span>
              <span>More</span>
            </button>
          </nav>
        ) : null}
      </div>

      <dialog
        className={`workspace-dialog${dialogContent === "role" ? " role-dialog" : ""}`}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog();
        }}
        onKeyDown={containDialogFocus}
        ref={dialogRef}
        aria-labelledby="workspace-dialog-title"
        onClose={() => {
          if (!dialogRef.current?.open) setDialog(null);
        }}
        onCancel={(event) => { event.preventDefault(); closeDialog(); }}
      >
        <div className="workspace-dialog-header">
          <h2 id="workspace-dialog-title">
            {dialogContent === "more" ? "More" : "Switch identity"}
          </h2>
          <button
            className="workspace-dialog-close button secondary"
            type="button"
            onClick={closeDialog}
            aria-label="Close dialog"
          >
            Close
          </button>
        </div>

        {dialogContent === "more" ? (
          <div className="workspace-dialog-list">
            {destinations
              .filter((item) => !item.mobile)
              .map((item) => (
                <Link
                  className="workspace-more-link"
                  href={`${WORKSPACE}/${item.path}`}
                  key={item.id}
                  onClick={closeDialog}
                  aria-current={
                    normalizedDestination === item.id ? "page" : undefined
                  }
                >
                  <Image
                    src={item.icon}
                    width={18}
                    height={18}
                    alt=""
                    aria-hidden="true"
                  />
                  <span>{item.label}</span>
                </Link>
              ))}
            <div className="workspace-role-options" aria-label="Selected role">
              <span className="workspace-role-caption">Selected role</span>
              {orderedRoles.map((option) => (
                <button
                  className="workspace-role-option"
                  type="button"
                  key={option.id}
                  aria-pressed={role === option.id}
                  onClick={() => chooseRole(option.id)}
                >
                  <span>{option.label}</span>
                  {role === option.id ? (
                    <Image src="/icons/check.svg" width={18} height={18} alt="" aria-hidden="true" />
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div
            className="workspace-role-options"
            aria-label="Choose a demo role"
          >
            {orderedRoles.map((option) => (
              <button
                className="workspace-role-option"
                type="button"
                key={option.id}
                aria-pressed={role === option.id}
                onClick={() => chooseRole(option.id)}
              >
                <span>{option.label}</span>
                {role === option.id ? <Image src="/icons/check.svg" width={18} height={18} alt="" aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        )}
      </dialog>
    </div>
  );
}
