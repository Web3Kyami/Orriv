import { bech32 } from "@scure/base";
import { getAddress, hexToBytes, isAddress } from "viem";

const DIANA_REST_ORIGIN = "https://api-testnet.qore.host";
const WINDOW_PATH = "/qorechain/pqc/v1/evm_window/";
const MAX_RESPONSE_BYTES = 16 * 1024;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

export interface EvmWindowStatus {
  readonly evmAddress: string;
  readonly nativeAddress: string;
  readonly found: boolean;
  readonly live: boolean;
  readonly openedHeight: bigint | null;
  readonly expiryHeight: bigint | null;
  readonly maxTransactions: bigint | null;
  readonly usedTransactions: bigint | null;
  readonly remainingTransactions: bigint | null;
  readonly maxValue: bigint | null;
  readonly usedValue: bigint | null;
  readonly remainingValue: bigint | null;
  readonly remainingBlocks: bigint | null;
  readonly nativeOnly: boolean | null;
  readonly allowedTargets: readonly string[] | null;
  /** v3.2.8 omitted these lists; null means the server did not return complete scope evidence. */
  readonly additionalScope: Readonly<{
    validators: readonly string[];
    stakingValidators: readonly string[];
    ibcReceivers: readonly string[];
  }> | null;
}

export class EvmWindowReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvmWindowReadError";
  }
}

export type WindowFetch = (input: URL, init: RequestInit) => Promise<Response>;

/** Encode an EVM address as QoreChain's native account form using the same 20 identity bytes. */
export function evmAddressToQorAddress(evmAddress: string): string {
  if (!isAddress(evmAddress)) throw new TypeError("EVM address is invalid");
  const normalized = getAddress(evmAddress);
  return bech32.encode("qor", bech32.toWords(hexToBytes(normalized)));
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new EvmWindowReadError("window response is malformed");
  return value as Record<string, unknown>;
}

function decimal(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value) || value.length > 80) throw new EvmWindowReadError(`window ${field} is malformed`);
  return BigInt(value);
}

function addressList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 16) throw new EvmWindowReadError(`window ${field} is malformed`);
  const result = value.map((item) => {
    if (typeof item !== "string" || !isAddress(item)) throw new EvmWindowReadError(`window ${field} is malformed`);
    return getAddress(item);
  });
  const normalized = result.map((item) => item.toLowerCase());
  if (new Set(normalized).size !== normalized.length) throw new EvmWindowReadError(`window ${field} has duplicates`);
  return Object.freeze(result);
}

function stringList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 16 || value.some((item) => typeof item !== "string" || item.length < 1 || item.length > 256)) {
    throw new EvmWindowReadError(`window ${field} is malformed`);
  }
  return Object.freeze(value as string[]);
}

function parseStatus(value: unknown, evmAddress: string, nativeAddress: string): EvmWindowStatus {
  const body = object(value);
  if (typeof body.found !== "boolean") throw new EvmWindowReadError("window response is malformed");
  if (!body.found) {
    if (body.live !== false) throw new EvmWindowReadError("absent window response is inconsistent");
    return Object.freeze({
      evmAddress, nativeAddress, found: false, live: false,
      openedHeight: null, expiryHeight: null, maxTransactions: null, usedTransactions: null,
      remainingTransactions: null, maxValue: null, usedValue: null, remainingValue: null,
      remainingBlocks: null, nativeOnly: null, allowedTargets: null, additionalScope: null,
    });
  }
  if (typeof body.live !== "boolean" || typeof body.native_only !== "boolean") throw new EvmWindowReadError("window response is malformed");
  const allowedTargets = addressList(body.allowed_targets, "allowed_targets");
  const listKeys = ["validators", "staking_validators", "ibc_receivers"] as const;
  const presentCount = listKeys.filter((key) => Object.hasOwn(body, key)).length;
  if (presentCount !== 0 && presentCount !== listKeys.length) throw new EvmWindowReadError("window scope response is incomplete");
  const additionalScope = presentCount === 0 ? null : Object.freeze({
    validators: addressList(body.validators, "validators"),
    stakingValidators: stringList(body.staking_validators, "staking_validators"),
    ibcReceivers: stringList(body.ibc_receivers, "ibc_receivers"),
  });
  return Object.freeze({
    evmAddress, nativeAddress, found: true, live: body.live,
    openedHeight: decimal(body.opened_height, "opened_height"),
    expiryHeight: decimal(body.expiry_height, "expiry_height"),
    maxTransactions: decimal(body.max_txs, "max_txs"),
    usedTransactions: decimal(body.used_txs, "used_txs"),
    remainingTransactions: decimal(body.remaining_txs, "remaining_txs"),
    maxValue: decimal(body.max_value, "max_value"),
    usedValue: decimal(body.used_value, "used_value"),
    remainingValue: decimal(body.remaining_value, "remaining_value"),
    remainingBlocks: decimal(body.remaining_blocks, "remaining_blocks"),
    nativeOnly: body.native_only,
    allowedTargets,
    additionalScope,
  });
}

async function boundedResponseText(response: Response): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && DECIMAL.test(contentLength) && BigInt(contentLength) > BigInt(MAX_RESPONSE_BYTES)) {
    throw new EvmWindowReadError("window response is too large");
  }
  if (!response.body) throw new EvmWindowReadError("window response body is unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new EvmWindowReadError("window response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new EvmWindowReadError("window response is not valid UTF-8");
  }
}

/** Reads public Diana window state only. The URL host is fixed; no signer or transaction API exists. */
export function createEvmWindowStatusReader(fetchImpl: WindowFetch = fetch) {
  return Object.freeze({
    async read(evmAddressText: string): Promise<EvmWindowStatus> {
      if (!isAddress(evmAddressText)) throw new TypeError("EVM address is invalid");
      const evmAddress = getAddress(evmAddressText);
      const nativeAddress = evmAddressToQorAddress(evmAddress);
      const url = new URL(`${WINDOW_PATH}${encodeURIComponent(nativeAddress)}`, DIANA_REST_ORIGIN);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json" },
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        throw new EvmWindowReadError("Diana window service is unavailable");
      }
      if (!response.ok) throw new EvmWindowReadError("Diana window service returned an error");
      let body: unknown;
      try {
        body = JSON.parse(await boundedResponseText(response)) as unknown;
      } catch (error) {
        if (error instanceof EvmWindowReadError) throw error;
        throw new EvmWindowReadError("Diana window response is malformed");
      }
      return parseStatus(body, evmAddress, nativeAddress);
    },
  });
}
