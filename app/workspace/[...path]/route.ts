export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function disabled(): Response {
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

// POST stays closed unless the reviewed Vercel runtime is explicitly enabled.
export function GET(): Response { return disabled(); }
export function POST(request: Request): Promise<Response> { return handleVercelLiveRequest(request); }
export function PUT(): Response { return disabled(); }
export function PATCH(): Response { return disabled(); }
export function DELETE(): Response { return disabled(); }
export function OPTIONS(): Response { return disabled(); }
import { handleVercelLiveRequest } from "../../../backend/chain/src/vercel-runtime";
