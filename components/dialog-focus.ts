import type { KeyboardEvent } from "react";

export function containDialogFocus(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
  const first = controls[0];
  const last = controls.at(-1);
  if (!first) {
    event.preventDefault();
    event.currentTarget.focus();
  } else if (
    event.shiftKey &&
    (document.activeElement === first || !event.currentTarget.contains(document.activeElement))
  ) {
    event.preventDefault();
    last?.focus();
  } else if (
    !event.shiftKey &&
    (document.activeElement === last || !event.currentTarget.contains(document.activeElement))
  ) {
    event.preventDefault();
    first.focus();
  }
}

export function openDialogElement(dialog: HTMLDialogElement | null) {
  if (!dialog || dialog.open) return;
  dialog.inert = false;
  dialog.removeAttribute("aria-hidden");
  dialog.showModal();
}

export function closeDialogElement(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.close();
  // The surface can remain painted during its exit transition. Its controls
  // stop accepting focus or actions as soon as the modal closes.
  dialog.inert = true;
  dialog.setAttribute("aria-hidden", "true");
}
