"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { DemoWorkspace } from "./DemoWorkspace";

export function DemoWorkspaceRoute({ children }: { children: ReactNode }) {
  const parts = usePathname().split("/").filter(Boolean);
  if (parts.length > 1 && (parts[1] !== "w" || parts[2] !== "northstar"))
    return children;
  return (
    <>
      <DemoWorkspace segments={parts.slice(3)} />
      {children}
    </>
  );
}
