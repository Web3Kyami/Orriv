const CHAIN_ID = 9800 as const;
const SIGNATURE_BYTES = 4627;
const MAX_ENVELOPE_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 8 * 1024;
const APPROVE_SELECTOR = "0xa4b33584";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const HEX32 = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

const REQUIRED_KEYS = [
  "format", "chain", "chainId", "guard", "proposalId", "signer", "guardCodeHash",
  "messageSha256", "signatureSha256", "signatureBytes", "calldata",
] as const;
const OPTIONAL_KEYS = [
  "target", "targetCodeHash", "targetGuard", "targetRegistered", "targetReadback", "targetDesired",
  "victimProposalId", "victimProposer", "victimStatus", "candidate", "candidateRole", "candidateFingerprint",
] as const;
const ALLOWED_KEYS = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);

export type ApprovalEnvelopeContext = Readonly<{
  /** Must be an independently configured guard address. */
  guard: string;
  /** Must come from the independently trusted deployment record. */
  guardCodeHash: string;
  /** Proposal selected by the user and read from the trusted chain source. */
  proposalId: string;
  /** Signer selected by the user and read from the trusted chain source. */
  signer: string;
  /** Exact approvalMessage bytes from the trusted chain source. Parsing does not fetch them. */
  approvalMessage: Uint8Array;
}>;

export type UnsignedApprovalRequest = Readonly<{
  chainId: typeof CHAIN_ID;
  to: string;
  value: bigint;
  data: string;
}>;

/**
 * Structural and supplied-context checks only. This does not establish that the
 * signature is valid now, that the proposal is pending, or that it is authorized.
 * Callers must supply approvalMessage and context from a current trusted chain read.
 */
export async function parseAndValidateApprovalEnvelope(
  text: string,
  context: ApprovalEnvelopeContext,
): Promise<UnsignedApprovalRequest> {
  try {
    return await parseEnvelope(text, context);
  } catch {
    // Do not attach raw input, calldata, signature bytes, or provider details to errors.
    throw new TypeError("Approval file is invalid or does not match the selected context.");
  }
}

async function parseEnvelope(text: string, context: ApprovalEnvelopeContext): Promise<UnsignedApprovalRequest> {
  if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > MAX_ENVELOPE_BYTES) reject();
  const envelope = parseFlatObject(text);
  for (const key of Object.keys(envelope)) if (!ALLOWED_KEYS.has(key)) reject();
  for (const key of REQUIRED_KEYS) if (!Object.hasOwn(envelope, key)) reject();
  validateOptionalFields(envelope);

  if (envelope.format !== "orriv-guard-approval-v1"
    || envelope.chain !== "qorechain-diana"
    || envelope.chainId !== CHAIN_ID
    || envelope.signatureBytes !== SIGNATURE_BYTES) reject();

  const envelopeGuard = normalizeAddress(envelope.guard);
  const envelopeProposalId = normalizeHash(envelope.proposalId);
  const envelopeSigner = normalizeAddress(envelope.signer);
  const envelopeGuardHash = normalizeHash(envelope.guardCodeHash);
  const expectedGuard = normalizeAddress(context.guard);
  const expectedProposalId = normalizeHash(context.proposalId);
  const expectedSigner = normalizeAddress(context.signer);
  const expectedGuardHash = normalizeHash(context.guardCodeHash);
  if (envelopeGuard !== expectedGuard
    || envelopeProposalId !== expectedProposalId
    || envelopeSigner !== expectedSigner
    || envelopeGuardHash !== expectedGuardHash) reject();

  if (!isByteArray(context.approvalMessage)
    || context.approvalMessage.byteLength < 1
    || context.approvalMessage.byteLength > MAX_MESSAGE_BYTES) reject();
  const expectedMessageHash = await sha256Hex(context.approvalMessage);
  if (!isSha256(envelope.messageSha256) || envelope.messageSha256.toLowerCase() !== expectedMessageHash) reject();
  if (!isSha256(envelope.signatureSha256)) reject();

  const calldata = decodeCanonicalApproval(envelope.calldata);
  if (calldata.proposalId !== expectedProposalId || calldata.signer !== expectedSigner) reject();
  if (await sha256Hex(calldata.signature) !== envelope.signatureSha256.toLowerCase()) reject();

  return Object.freeze({
    chainId: CHAIN_ID,
    to: expectedGuard,
    value: BigInt(0),
    data: calldata.canonicalData,
  });
}

function parseFlatObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    reject();
  }
  if (!isRecord(parsed)) reject();

  const keys = rootObjectKeys(text);
  if (keys.length !== Object.keys(parsed).length || new Set(keys).size !== keys.length) reject();
  for (const value of Object.values(parsed)) {
    if (value === null || (typeof value === "object")) reject();
  }
  return parsed;
}

/** Scan only root keys after JSON.parse has already established JSON syntax. */
function rootObjectKeys(text: string): string[] {
  let index = skipSpace(text, 0);
  if (text[index] !== "{") reject();
  index = skipSpace(text, index + 1);
  const keys: string[] = [];
  if (text[index] === "}") return keys;

  while (index < text.length) {
    if (text[index] !== '"') reject();
    const keyEnd = quotedStringEnd(text, index);
    let key: unknown;
    try {
      key = JSON.parse(text.slice(index, keyEnd)) as unknown;
    } catch {
      reject();
    }
    if (typeof key !== "string") reject();
    keys.push(key);
    index = skipSpace(text, keyEnd);
    if (text[index] !== ":") reject();
    index = skipSpace(text, index + 1);
    if (text[index] === "{" || text[index] === "[") reject();
    if (text[index] === '"') {
      index = quotedStringEnd(text, index);
    } else {
      const start = index;
      while (index < text.length && text[index] !== "," && text[index] !== "}") index++;
      if (start === index) reject();
    }
    index = skipSpace(text, index);
    if (text[index] === "}") return keys;
    if (text[index] !== ",") reject();
    index = skipSpace(text, index + 1);
  }
  reject();
}

function quotedStringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === '"') return index + 1;
    index++;
  }
  reject();
}

function skipSpace(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/.test(text[index]!)) index++;
  return index;
}

function validateOptionalFields(envelope: Record<string, unknown>): void {
  for (const key of OPTIONAL_KEYS) {
    if (!Object.hasOwn(envelope, key)) continue;
    const value = envelope[key];
    if (key === "targetRegistered") {
      if (typeof value !== "boolean") reject();
      continue;
    }
    if (typeof value !== "string" || value.length > 512) reject();
    if (["target", "targetGuard", "victimProposer", "candidate"].includes(key)) normalizeAddress(value);
    if (["targetCodeHash", "victimProposalId", "candidateFingerprint"].includes(key)) normalizeHash(value);
  }
}

function decodeCanonicalApproval(data: unknown): {
  proposalId: string;
  signer: string;
  signature: Uint8Array;
  canonicalData: string;
} {
  const signatureHexLength = SIGNATURE_BYTES * 2;
  const paddedSignatureHexLength = Math.ceil(SIGNATURE_BYTES / 32) * 32 * 2;
  const expectedLength = 2 + 8 + 3 * 64 + 64 + paddedSignatureHexLength;
  if (typeof data !== "string" || data.length !== expectedLength || !/^0x[0-9a-f]+$/i.test(data)) reject();
  const hex = data.toLowerCase();
  if (hex.slice(0, 10) !== APPROVE_SELECTOR) reject();

  const proposalId = `0x${hex.slice(10, 74)}`;
  const signerWord = hex.slice(74, 138);
  if (!/^0{24}[0-9a-f]{40}$/.test(signerWord)) reject();
  const signer = `0x${signerWord.slice(24)}`;
  if (hex.slice(138, 202) !== uintWord(96)) reject();
  if (hex.slice(202, 266) !== uintWord(SIGNATURE_BYTES)) reject();

  const signatureStart = 266;
  const signatureEnd = signatureStart + signatureHexLength;
  const signatureHex = hex.slice(signatureStart, signatureEnd);
  const padding = hex.slice(signatureEnd);
  if (padding !== "0".repeat(paddedSignatureHexLength - signatureHexLength)) reject();

  const canonicalData = `${APPROVE_SELECTOR.slice(2)}${proposalId.slice(2)}${"0".repeat(24)}${signer.slice(2)}${uintWord(96)}${uintWord(SIGNATURE_BYTES)}${signatureHex}${padding}`;
  if (`0x${canonicalData}` !== hex) reject();
  return { proposalId, signer, signature: bytesFromHex(signatureHex), canonicalData: `0x${canonicalData}` };
}

function uintWord(value: number): string {
  return value.toString(16).padStart(64, "0");
}

function bytesFromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) reject();
  const input = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(input).set(bytes);
  const digest = await subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeAddress(value: unknown): string {
  if (typeof value !== "string" || !ADDRESS.test(value) || value.toLowerCase() === ZERO_ADDRESS) reject();
  return value.toLowerCase();
}

function normalizeHash(value: unknown): string {
  if (typeof value !== "string" || !HEX32.test(value) || value.toLowerCase() === `0x${"0".repeat(64)}`) reject();
  return value.toLowerCase();
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function isByteArray(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reject(): never {
  throw new Error("invalid approval envelope");
}
