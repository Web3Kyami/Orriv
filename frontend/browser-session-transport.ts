import type { SessionChallenge, SessionTransport, SessionVerification } from "./provider/session-client.ts";

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    throw new Error("Session request failed");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Same-origin adapter for the server-owned session HTTP contract. */
export class BrowserSessionTransport implements SessionTransport {
  private readonly fetcher: FetchLike;
  private readonly origin: () => string;

  constructor(fetcher: FetchLike | undefined = undefined, origin: () => string = () => window.location.origin) {
    this.fetcher = fetcher ?? globalThis.fetch.bind(globalThis);
    this.origin = origin;
  }

  async challenge(address: string): Promise<SessionChallenge> {
    const response = await this.post("/session/challenge", { address });
    const body = await readJson(response);
    if (!isRecord(body) || typeof body.challengeId !== "string" || !body.challengeId
      || typeof body.message !== "string" || !body.message) {
      throw new Error("Session request failed");
    }
    return { challengeId: body.challengeId, message: body.message };
  }

  async verify(challengeId: string, signature: string): Promise<SessionVerification> {
    const response = await this.post("/session/verify", { challengeId, signature });
    const body = await readJson(response);
    // The server establishes auth by returning an expiring HttpOnly cookie and expiry metadata.
    if (!isRecord(body) || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))
      || Date.parse(body.expiresAt) <= Date.now()) {
      throw new Error("Session request failed");
    }
    return { authenticated: true };
  }

  async logout(): Promise<void> {
    const response = await this.post("/session/logout", {});
    if (!response.ok) throw new Error("Session cleanup failed");
  }

  async readWorkspace(expectedAddress: string): Promise<{ address: string; workspaceId: string; chainId: number }> {
    const body = await readJson(await this.post("/workspace/read", {}));
    if (!isRecord(body) || !isRecord(body.identity)
      || !isRecord(body.snapshot)
      || typeof body.identity.address !== "string" || !/^0x[0-9a-f]{40}$/i.test(body.identity.address)
      || body.identity.address.toLowerCase() !== expectedAddress.toLowerCase()
      || typeof body.identity.workspaceId !== "string" || !/^0x[0-9a-f]{40}$/i.test(body.identity.workspaceId)
      || body.identity.chainId !== 9800) {
      throw new Error("Workspace access could not be verified");
    }
    return {
      address: body.identity.address,
      workspaceId: body.identity.workspaceId,
      chainId: body.identity.chainId,
    };
  }

  private async post(path: string, body: object): Promise<Response> {
    const origin = this.origin();
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname !== path || url.search || url.hash) {
      throw new Error("Session request failed");
    }
    const response = await this.fetcher(url, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Session request failed");
    return response;
  }
}
