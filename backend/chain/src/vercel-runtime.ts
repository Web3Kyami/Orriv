import { createDianaLiveGateway, parseDianaLiveConfig, type DianaLiveEnvironment } from "./live-config.ts";
import { createNeonDatabase } from "./neon-pool.ts";
import { createNeonSessionStore } from "./neon-session-store.ts";
import { createServerlessSessionAuth } from "./serverless-session-auth.ts";
import { createVercelDianaSessionHandler } from "./vercel-session-handler.ts";
import type { SessionHttpRateOperation } from "./session-http.ts";

const LIMITS: Readonly<Record<SessionHttpRateOperation, number>> = Object.freeze({
  challenge: 12, verify: 12, logout: 30, "workspace-read": 60,
  "proposal-read": 30, "history-read": 30, "approval-context": 30,
  "approval-receipt": 30, "proposal-prepare": 30, "proposal-receipt": 30,
  "execution-prepare": 30, "execution-receipt": 30, "window-status": 30,
  "candidate-signer-inspect": 20, "candidate-target-inspect": 20,
});

/** Prepare a Vercel-only live handler; callers must retain the default-closed route gate. */
export function createVercelRuntime(environment: DianaLiveEnvironment) {
  if (environment.ORRIV_VERCEL_LIVE_ENABLED !== "true" || environment.VERCEL !== "1") {
    throw new Error("Vercel live runtime is not enabled");
  }
  const origin = environment.ORRIV_PUBLIC_ORIGIN;
  const connectionString = environment.DATABASE_URL;
  if (!origin || !connectionString) throw new Error("Vercel live configuration is incomplete");
  const config = parseDianaLiveConfig(environment);
  const gateway = createDianaLiveGateway(environment);
  const store = createNeonSessionStore(createNeonDatabase(connectionString));
  const auth = createServerlessSessionAuth({ origin, domain: new URL(origin).host, workspaceId: config.guardAddress }, {
    store,
    isWorkspaceMember: async (address, workspaceId) => {
      if (workspaceId.toLowerCase() !== config.guardAddress.toLowerCase()) return false;
      const snapshot = await gateway.getWorkspace();
      return snapshot.guard.workspaceId.toLowerCase() === workspaceId.toLowerCase()
        && (snapshot.guard.executor.toLowerCase() === address.toLowerCase()
          || snapshot.signers.some(signer => signer.address.toLowerCase() === address.toLowerCase()));
    },
  });
  return createVercelDianaSessionHandler({ origin, dianaEnvironment: environment, productionEnabled: true,
    dependencies: { auth, cursorStore: store,
      consumeRateLimit: (key, operation) => store.consumeRateLimit(key, operation, Date.now(), 60_000, LIMITS[operation], 4096) } });
}

let cached: ReturnType<typeof createVercelRuntime> | undefined;

/** Fail closed until explicitly configured; never expose setup errors to clients. */
export async function handleVercelLiveRequest(request: Request): Promise<Response> {
  if (process.env.ORRIV_VERCEL_LIVE_ENABLED !== "true" || process.env.VERCEL !== "1") {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  try {
    cached ??= createVercelRuntime(process.env);
    return await cached(request);
  } catch {
    return new Response("Service unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
