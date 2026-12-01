export type CandidateBlock = { number: string; hash: string; timestamp: string };
export type CandidateSignerResult = {
  kind: "signer";
  address: string;
  keyFingerprint: string;
  algorithmId: 1;
  possessionProven: true;
  block: CandidateBlock;
};
export type CandidateTargetResult = {
  kind: "target";
  address: string;
  targetKind: "pause" | "registry";
  runtimeCodeHash: string;
  guard: string;
  block: CandidateBlock;
};

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

function block(value: unknown): CandidateBlock | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.number !== "string" || !DECIMAL.test(item.number)
    || typeof item.timestamp !== "string" || !DECIMAL.test(item.timestamp)
    || typeof item.hash !== "string" || !HASH.test(item.hash)) return null;
  return { number: item.number, timestamp: item.timestamp, hash: item.hash };
}

export function parseCandidateSigner(value: unknown, requestedAddress: string): CandidateSignerResult | null {
  if (!ADDRESS.test(requestedAddress) || !value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const parsedBlock = block(item.block);
  if (typeof item.address !== "string" || !ADDRESS.test(item.address) || item.address.toLowerCase() !== requestedAddress.toLowerCase()
    || typeof item.keyFingerprint !== "string" || !HASH.test(item.keyFingerprint)
    || item.algorithmId !== 1 || item.possessionProven !== true || !parsedBlock) return null;
  return { kind: "signer", address: item.address, keyFingerprint: item.keyFingerprint, algorithmId: 1, possessionProven: true, block: parsedBlock };
}

export function parseCandidateTarget(value: unknown, requestedAddress: string, requestedKind: "pause" | "registry", expectedGuard: string): CandidateTargetResult | null {
  if (!ADDRESS.test(requestedAddress) || !ADDRESS.test(expectedGuard) || !value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const parsedBlock = block(item.block);
  if (typeof item.address !== "string" || !ADDRESS.test(item.address) || item.address.toLowerCase() !== requestedAddress.toLowerCase()
    || item.kind !== requestedKind || typeof item.runtimeCodeHash !== "string" || !HASH.test(item.runtimeCodeHash)
    || typeof item.guard !== "string" || !ADDRESS.test(item.guard) || item.guard.toLowerCase() !== expectedGuard.toLowerCase() || !parsedBlock) return null;
  return { kind: "target", address: item.address, targetKind: requestedKind, runtimeCodeHash: item.runtimeCodeHash, guard: item.guard, block: parsedBlock };
}
