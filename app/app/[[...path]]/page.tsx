import { notFound } from "next/navigation";
import { LiveWorkspace } from "../../../components/LiveWorkspace";

export default async function ProtectedPage({ params }: { params: Promise<{ path?: string[] }> }) {
  if ((process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET !== "true") || process.env.NEXT_PUBLIC_ORRIV_SESSION_ENABLED !== "true") notFound();
  const path = (await params).path ?? [];
  if (path[0] !== "w" || !/^0x[0-9a-f]{40}$/i.test(path[1] ?? "")) notFound();
  return <LiveWorkspace workspaceId={path[1]!} segments={path.slice(2)} />;
}
