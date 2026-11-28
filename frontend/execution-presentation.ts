/** UI evidence supplied by an integration owner, not a provider API.
 * confirmed means a successful receipt bound to this action; a merely mined
 * failed receipt must be rejected. Scope is a non-secret context revision. */
export type ReceiptEvidence = {
  operationId: string;
  requestScope: string;
  confirmedAt?: string;
  status: "pending" | "unknown" | "rejected" | "confirmed";
  transactionHash?: string;
  explorerUrl?: string;
};

export type ReadbackEvidence = {
  operationId: string;
  requestScope: string;
} & (
  | { status: "not-checked" | "checking" | "unavailable" }
  | { status: "mismatch"; expected: string; observed: string }
  | { status: "verified"; expected: string; value: string; verifiedAt: string }
);

export type ExecutionPresentation = {
  kind: "pending" | "unknown" | "rejected" | "unavailable" | "stale" | "readback" | "mismatch" | "verified";
  transaction: string;
  target: string;
  outcome: string;
};

const transactionHashPattern = /^0x[0-9a-fA-F]{64}$/;
export const isTransactionHash = (value: unknown): value is string =>
  typeof value === "string" && transactionHashPattern.test(value);

export function executionPresentation(
  operationId: string,
  receipt: ReceiptEvidence,
  readback: ReadbackEvidence,
  requestScope: string,
  nowMs: number,
): ExecutionPresentation {
  const result = (kind: ExecutionPresentation["kind"], transaction: string, target: string, outcome: string) => ({ kind, transaction, target, outcome });
  if (!operationId || !requestScope || receipt.operationId !== operationId || readback.operationId !== operationId || receipt.requestScope !== requestScope || readback.requestScope !== requestScope)
    return result("stale", "Not verified", "Not verified", "Result does not match this operation");
  if (receipt.status === "pending")
    return result("pending", "Pending", "Not verified", "Not confirmed");
  if (receipt.status === "unknown")
    return result("unknown", "Status unknown", "Not verified", "Not confirmed");
  if (receipt.status === "rejected")
    return result("rejected", "Failed", "Not verified", "Execution failed");
  if (receipt.status !== "confirmed" || !isTransactionHash(receipt.transactionHash))
    return result("unavailable", "Not verified", "Not verified", "Receipt could not be verified");
  const confirmedAt = typeof receipt.confirmedAt === "string" ? Date.parse(receipt.confirmedAt) : NaN;
  if (!Number.isFinite(nowMs) || !Number.isFinite(confirmedAt) || confirmedAt > nowMs)
    return result("unavailable", "Not verified", "Not verified", "Receipt could not be verified");
  if (readback.status === "verified") {
    if (typeof readback.value !== "string" || !readback.value.trim() || typeof readback.verifiedAt !== "string" || (!Number.isFinite(Date.parse(readback.verifiedAt)) || Date.parse(readback.verifiedAt) < confirmedAt || Date.parse(readback.verifiedAt) > nowMs))
      return result("unavailable", "Confirmed", "Not verified", "Target state could not be verified");
    if (typeof readback.expected !== "string" || !readback.expected.trim())
      return result("unavailable", "Confirmed", "Not verified", "Target state could not be verified");
    if (readback.value !== readback.expected)
      return result("mismatch", "Confirmed", readback.value, "Target state does not match");
    return result("verified", "Confirmed", `Verified: ${readback.value}`, "Target state verified");
  }
  if (readback.status === "mismatch")
    return typeof readback.observed === "string" && readback.observed.trim()
      ? result("mismatch", "Confirmed", readback.observed, "Target state does not match")
      : result("unavailable", "Confirmed", "Not verified", "Target state could not be verified");
  if (readback.status === "unavailable")
    return result("unavailable", "Confirmed", "Verification unavailable", "Not verified");
  return readback.status === "not-checked" || readback.status === "checking"
    ? result("readback", "Confirmed", "Verification pending", "Not verified")
    : result("unavailable", "Confirmed", "Not verified", "Target state could not be verified");
}

/** Render a link only for a supplied hash and the integration's configured explorer. */
export function transactionExplorerHref(
  hash: unknown,
  href: unknown,
  allowedOrigin: string | undefined,
): string | undefined {
  if (!isTransactionHash(hash) || typeof href !== "string" || !allowedOrigin) return;
  try {
    const url = new URL(href);
    const configured = new URL(allowedOrigin);
    if (url.protocol !== "https:" || configured.protocol !== "https:" || url.username || url.password || url.origin !== configured.origin) return;
    if (!(url.pathname + url.search).toLowerCase().includes(hash.toLowerCase())) return;
    return url.href;
  } catch {
    return;
  }
}
