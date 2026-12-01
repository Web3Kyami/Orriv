import { notFound } from "next/navigation";
export default async function DemoPage({
  params,
}: {
  params: Promise<{ path?: string[] }>;
}) {
  if ((process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET !== "true")) notFound();
  const { path = [] } = await params;
  if (path.length && (path[0] !== "w" || path[1] !== "northstar")) notFound();
  return null;
}
