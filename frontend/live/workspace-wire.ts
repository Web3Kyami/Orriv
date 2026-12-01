// @ts-expect-error Node's strip-types runner requires explicit TypeScript extensions.
import { toLiveWorkspacePresentation, type DianaWorkspaceSnapshot } from "./workspace-presentation.ts";

/** Validate the session scope and restore the gateway's JSON-encoded integer fields. */
export function presentAuthorizedWorkspace(value: unknown, account: string, workspaceId: string) {
  if (!record(value) || !record(value.identity) || !record(value.snapshot)) throw new Error("Workspace unavailable");
  const identity = value.identity;
  if (!address(account) || !address(workspaceId) || !address(identity.address) || !address(identity.workspaceId)
    || identity.address.toLowerCase() !== account.toLowerCase() || identity.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
    || identity.chainId !== 9800) throw new Error("Workspace unavailable");
  const raw = value.snapshot;
  if (!record(raw.block) || !record(raw.guard) || !record(raw.policy) || !Array.isArray(raw.signers) || !Array.isArray(raw.targets)
    || !address(raw.guard.address) || raw.guard.address.toLowerCase() !== workspaceId.toLowerCase()) throw new Error("Workspace unavailable");
  const integer = (v: unknown): bigint => {
    if (typeof v !== "string" || !/^(0|[1-9][0-9]*)$/.test(v) || v.length > 78) throw new Error("Workspace unavailable");
    return BigInt(v);
  };
  const snapshot = {
    ...raw,
    block: { ...raw.block, number: integer(raw.block.number), timestamp: integer(raw.block.timestamp) },
    policy: { ...raw.policy, epoch: integer(raw.policy.epoch) },
  } as unknown as DianaWorkspaceSnapshot;
  return toLiveWorkspacePresentation(snapshot, (target) => `/app/w/${workspaceId}/contracts/${target}`);
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function address(value: unknown): value is string { return typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value); }
