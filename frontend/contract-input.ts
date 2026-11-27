export type ContractTarget = { address: string; name?: string };

export type ContractInputResult =
  | { ok: true; address: string }
  | { ok: false; reason: "required" | "format" | "already-linked" };

/** Checks only the EVM address shape. It does not establish network or guard compatibility. */
export function validateContractAddress(
  value: string,
  existingTargets: readonly ContractTarget[] = [],
): ContractInputResult {
  const address = value.trim();
  if (!address) return { ok: false, reason: "required" };
  if (!/^0x[\da-fA-F]{40}$/.test(address))
    return { ok: false, reason: "format" };
  if (existingTargets.some((target) => target.address.toLowerCase() === address.toLowerCase()))
    return { ok: false, reason: "already-linked" };
  return { ok: true, address };
}
