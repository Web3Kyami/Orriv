import { notFound } from "next/navigation";
import { DemoWorkspace } from "../../../components/DemoWorkspace";
export default async function DemoPage({
  params,
}: {
  params: Promise<{ path?: string[] }>;
}) {
  if (process.env.NODE_ENV === "production") notFound();
  const { path = [] } = await params;
  if (path.length && (path[0] !== "w" || path[1] !== "northstar")) notFound();
  return <DemoWorkspace segments={path.slice(2)} />;
}
