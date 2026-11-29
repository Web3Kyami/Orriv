import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  getAddress,
  http,
  isAddress,
  type Address,
  type Hex,
} from "viem";
import { defineChain } from "viem";
import { DIANA_CHAIN_ID, DIANA_RPC_URL, type BlockSnapshot } from "./index.ts";
import type { ExecutionChainReader, ExecutionReceipt, ExecutionTransaction } from "./execution.ts";

export interface ViemExecutionClient {
  getChainId(): Promise<number>;
  getTransaction(args: { hash: Hex }): Promise<{
    hash: Hex;
    chainId?: number;
    to: Address | null;
    from: Address;
    input: Hex;
    value: bigint;
  }>;
  getTransactionReceipt(args: { hash: Hex }): Promise<{
    transactionHash: Hex;
    status: "success" | "reverted";
    blockNumber: bigint;
    blockHash: Hex;
  }>;
  getBlock(args: { blockNumber: bigint }): Promise<{
    number: bigint;
    hash: Hex | null;
    timestamp: bigint;
  }>;
}

export function createViemExecutionReader(client: ViemExecutionClient): ExecutionChainReader {
  return {
    getChainId: () => client.getChainId(),
    getTransaction: async (hash): Promise<ExecutionTransaction | null> => {
      try {
        const transaction = await client.getTransaction({ hash });
        return {
          hash: transaction.hash,
          chainId: transaction.chainId ?? -1,
          to: transaction.to,
          from: transaction.from,
          input: transaction.input,
          value: transaction.value,
        };
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return null;
        throw error;
      }
    },
    getReceipt: async (hash): Promise<ExecutionReceipt | null> => {
      try {
        const receipt = await client.getTransactionReceipt({ hash });
        return {
          transactionHash: receipt.transactionHash,
          status: receipt.status,
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
        };
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    getBlock: async (number): Promise<BlockSnapshot> => {
      const block = await client.getBlock({ blockNumber: number });
      if (block.number !== number || block.hash === null) throw new Error("Diana returned an incomplete block");
      return { number: block.number, hash: block.hash, timestamp: block.timestamp };
    },
  };
}

const dianaChain = defineChain({
  id: DIANA_CHAIN_ID,
  name: "QoreChain Diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [DIANA_RPC_URL] } },
});

export function createDianaHttpExecutionReader(rpcUrl: string = DIANA_RPC_URL): ExecutionChainReader {
  let parsed: URL;
  try {
    if (!/^https?:\/\//i.test(rpcUrl) || /[\\\s]/.test(rpcUrl)) throw new TypeError("RPC URL must use an unambiguous HTTP(S) URL");
    parsed = new URL(rpcUrl);
  } catch {
    throw new TypeError("RPC URL is invalid");
  }
  if (parsed.username || parsed.password) throw new TypeError("RPC URL must not contain credentials");
  const localHttp = parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !localHttp) {
    throw new TypeError("RPC URL must use HTTPS except for exact localhost or 127.0.0.1 HTTP endpoints");
  }
  const client = createPublicClient({ chain: dianaChain, transport: http(rpcUrl, { timeout: 12_000 }) });
  return createViemExecutionReader(client);
}
