import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { DemoWorkspaceRoute } from "../../components/DemoWorkspaceRoute";

export default function DemoLayout({ children }: { children: ReactNode }) {
  if (process.env.NODE_ENV === "production") notFound();
  return <DemoWorkspaceRoute>{children}</DemoWorkspaceRoute>;
}
