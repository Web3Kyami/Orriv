import { isIP } from "node:net";
import { createDianaLiveGateway, parseDianaLiveConfig, type DianaLiveConfig, type DianaLiveEnvironment, type DianaLiveReaderFactory } from "./live-config.ts";
import { createDianaHttpReader, type ChainReader } from "./index.ts";
import { createCandidateOnboardingService } from "./candidate-onboarding.ts";
import { SessionAuthError, type SessionIdentity } from "./session-auth.ts";
import { createSessionHttpHandler, type SessionHttpAuth, type SessionHttpRateOperation } from "./session-http.ts";
import { createDianaHttpProposalEventReader, createProposalHistoryReader, type ProposalCursorStore, type ProposalHistoryEventReader } from "./proposal-events.ts";
import { createLiveHistory } from "./live-history.ts";
import { createDianaApprovalGateway, createDianaHttpApprovalContextReader } from "./approval-context.ts";
import { createLiveProposalReconciler } from "./live-proposal-reconcile.ts";
import { createLiveApprovalReconciler } from "./live-approval-reconcile.ts";
import { createDianaHttpExecutionReader } from "./execution-rpc.ts";
import { createLiveExecutionService } from "./live-execution.ts";
import { createEvmWindowStatusReader } from "./window-status.ts";
import { createLiveProposalService, type GuardAction } from "./live-proposals.ts";
import type { WorkspaceSnapshot } from "./index.ts";

const REVIEWED_IMMUTABLE_GUARD = "0xc5ea4a98b792139859ac59a8fdde102853d1e6f0";
const REVIEWED_IMMUTABLE_TARGETS: Readonly<Record<string, string>> = Object.freeze({
  "0x265c6b6a001b890d05f90b42c883413bf1ce1c0d": "0x1bb21ec0f1a5dceae56bf473b898d66534d4992f81f139b8d06c81aba5615305",
  "0x69e79cef010804ffc44186cee0ad404788a2eb29": "0xf22e3aad5024f32818cfb7aa5262e15c3a86552dd40c0038027199d8ec233270",
});

export interface VercelSessionDependencies {
  /** Must be backed by shared durable challenge/session storage, never createSessionAuth's process-local maps. */
  auth: SessionHttpAuth;
  /** Distributed limiter; rejects when storage is missing or unavailable. */
  consumeRateLimit: (key: string, operation: SessionHttpRateOperation) => Promise<boolean>;
  /** Shared cursor storage. Required even when the caller uses only the first history page. */
  cursorStore: ProposalCursorStore;
  readerFactory?: DianaLiveReaderFactory;
  proposalHistoryReaderFactory?: (config: DianaLiveConfig) => ProposalHistoryEventReader;
}

export interface VercelSessionHandlerOptions {
  origin: string;
  dianaEnvironment: DianaLiveEnvironment;
  dependencies: VercelSessionDependencies;
  /** Must be explicitly true in the production route adapter after Vercel ingress is verified. */
  productionEnabled: boolean;
}

function exactOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new TypeError("Vercel session origin must be an exact HTTPS origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== value || url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError("Vercel session origin must be an exact HTTPS origin");
  }
  return url.origin;
}

function publicIp(value: string | null): string | null {
  if (!value || value.trim() !== value || value.includes(",") || isIP(value) === 0) return null;
  const ip = value.toLowerCase();
  if (isIP(ip) === 4) {
    const octets = ip.split(".").map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b! >= 64 && b! <= 127)
      || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2))))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113)) return null;
    return ip;
  }
  // Only global-unicast IPv6 addresses. Reject loopback, unspecified, mapped, ULA,
  // link-local, multicast, and documentation space.
  const firstHextet = Number.parseInt(ip.split(":")[0] || "0", 16);
  if (ip.includes("%") || firstHextet < 0x2000 || firstHextet > 0x3fff
    || ip === "::" || ip === "::1" || ip.startsWith("::ffff:") || ip.startsWith("fc") || ip.startsWith("fd")
    || /^fe[89ab]/.test(ip) || ip.startsWith("ff") || ip.startsWith("2001:db8:")) return null;
  return ip;
}

/** Vercel overwrites x-forwarded-for at ingress. Require a single canonical IP and
 * Vercel's request id marker. Do not accept x-real-ip or caller-selected identity headers. */
export function vercelPlatformClientIp(request: Request): string | null {
  const requestId = request.headers.get("x-vercel-id");
  if (!requestId || requestId.length > 512 || !/^[A-Za-z0-9._:-]+$/.test(requestId)) return null;
  const forwarded = request.headers.get("x-forwarded-for");
  if (!forwarded || forwarded.trim() !== forwarded || forwarded.includes(",")) return null;
  return publicIp(forwarded);
}

function isMember(snapshot: WorkspaceSnapshot, address: string, workspaceId: string): boolean {
  return snapshot.guard.workspaceId.toLowerCase() === workspaceId.toLowerCase()
    && (snapshot.guard.executor.toLowerCase() === address.toLowerCase()
      || snapshot.signers.some(signer => signer.address.toLowerCase() === address.toLowerCase()));
}

function requireFreshMembership(snapshot: WorkspaceSnapshot, identity: SessionIdentity): void {
  if (!isMember(snapshot, identity.address, identity.workspaceId)) {
    throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
  }
}

/** Compose the Diana routes only when explicitly enabled and all shared dependencies exist. */
export function createVercelDianaSessionHandler(options: VercelSessionHandlerOptions) {
  if (options.productionEnabled !== true) throw new TypeError("Vercel Diana session routes are disabled");
  const origin = exactOrigin(options.origin);
  if (!options.dependencies?.auth || !options.dependencies.consumeRateLimit || !options.dependencies.cursorStore) {
    throw new TypeError("Vercel Diana session routes require shared auth, rate-limit, and cursor dependencies");
  }
  const liveConfig = parseDianaLiveConfig(options.dianaEnvironment);
  const gateway = createDianaLiveGateway(options.dianaEnvironment, options.dependencies.readerFactory);
  const candidateReader: ChainReader = options.dependencies.readerFactory?.(liveConfig)
    ?? createDianaHttpReader(liveConfig.guardAddress, liveConfig.guardDeploymentBlock, liveConfig.rpcUrl);
  const eventReader = options.dependencies.proposalHistoryReaderFactory?.(liveConfig)
    ?? createDianaHttpProposalEventReader(liveConfig.guardAddress, liveConfig.rpcUrl);
  const historyReader = createProposalHistoryReader(eventReader, liveConfig.guardAddress,
    liveConfig.expectedGuardRuntimeCodeHash, liveConfig.guardDeploymentBlock, 5_000n,
    { cursorStore: options.dependencies.cursorStore });
  const readLiveHistory = createLiveHistory({ list: cursor => historyReader.list(cursor), getProposal: id => gateway.getProposal(id) });
  const approvalReader = createDianaHttpApprovalContextReader(liveConfig.guardAddress, liveConfig.guardDeploymentBlock, liveConfig.rpcUrl);
  const approvalGateway = createDianaApprovalGateway(gateway, approvalReader, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const executionReader = createDianaHttpExecutionReader(liveConfig.rpcUrl);
  const approvalReconciler = createLiveApprovalReconciler(executionReader, approvalGateway, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const proposalReconciler = createLiveProposalReconciler(executionReader, eventReader, gateway, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const windowReader = createEvmWindowStatusReader();
  const immutableTargets = liveConfig.guardAddress.toLowerCase() === REVIEWED_IMMUTABLE_GUARD ? REVIEWED_IMMUTABLE_TARGETS : {};
  const candidateOnboarding = createCandidateOnboardingService({ guardAddress: liveConfig.guardAddress,
    expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash, immutableTargetRuntimeHashes: immutableTargets,
    gateway, reader: candidateReader });
  const proposalService = createLiveProposalService({ guardAddress: liveConfig.guardAddress,
    expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash, immutableTargets, gateway, candidateOnboarding });
  const executionService = liveConfig.guardAddress.toLowerCase() === REVIEWED_IMMUTABLE_GUARD
    && liveConfig.expectedGuardRuntimeCodeHash.toLowerCase() === "0x74303318b1594f9c3eed4512e38a850683100b2b18c8a473736298ce9bc0e16c"
    ? createLiveExecutionService({ guardAddress: liveConfig.guardAddress, expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash,
      expectedExecutor: "0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C", trustedImmutableTargetRuntimeHashes: REVIEWED_IMMUTABLE_TARGETS,
      gateway, transactionReader: executionReader }) : null;
  const assertCurrent = async (identity: SessionIdentity) => requireFreshMembership(await gateway.getWorkspace(), identity);
  const handle = createSessionHttpHandler({ origin, maxBodyBytes: 16 * 1024 }, {
    auth: options.dependencies.auth,
    getTrustedRateLimitKey: async request => vercelPlatformClientIp(request),
    consumeRateLimit: options.dependencies.consumeRateLimit,
    readWorkspace: async identity => { const snapshot = await gateway.getWorkspace(); requireFreshMembership(snapshot, identity); return { identity, snapshot }; },
    readHistory: async (identity, cursor) => { const page = await readLiveHistory(cursor); await assertCurrent(identity); return page; },
    readProposal: async (identity, proposalId) => { const proposal = await gateway.getProposal(proposalId); await assertCurrent(identity); return { proposal }; },
    readApprovalContext: async (identity, proposalId) => { const value = await approvalGateway.getApprovalContext(proposalId, identity.address); await assertCurrent(identity); return value; },
    readApprovalReceipt: async (identity, input) => { const value = await approvalReconciler.reconcile(identity, input); await assertCurrent(identity); return value; },
    readProposalReceipt: async (identity, input) => { const value = await proposalReconciler(identity, input); await assertCurrent(identity); return value; },
    prepareProposal: async (identity, action, expiry) => { const value = await proposalService.prepare({ identity, action: action as GuardAction, expiry }); await assertCurrent(identity); return value; },
    prepareExecution: async (identity, proposalId) => { if (!executionService) throw new Error("Execution is not configured for this deployment"); const value = await executionService.prepare({ identity, proposalId }); await assertCurrent(identity); return value; },
    readExecutionReceipt: async (identity, proposalId, transactionHash) => { if (!executionService) throw new Error("Execution is not configured for this deployment"); const value = await executionService.reconcile({ identity, proposalId, transactionHash }); await assertCurrent(identity); return value; },
    readWindowStatus: async identity => { const value = await windowReader.read(identity.address); await assertCurrent(identity); return value; },
    inspectCandidateSigner: async (identity, candidateAddress, currentSigner) => { const value = currentSigner
      ? await candidateOnboarding.inspectReplacement(identity, currentSigner, candidateAddress)
      : await candidateOnboarding.inspectSigner(identity, candidateAddress); await assertCurrent(identity); return value; },
    inspectCandidateTarget: async (identity, candidateAddress, kind) => { const value = await candidateOnboarding.inspectTarget(identity, candidateAddress, kind); await assertCurrent(identity); return value; },
  });
  return handle;
}

/** Routes remain private until a deployment supplies verified shared dependencies. */
export function disabledVercelSessionResponse(): Response {
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}
