"use client";

import { useRouter } from "next/navigation";
import { ConnectionView } from "./ConnectionView";

export function ConnectEntry() {
  const router = useRouter();
  return (
    <ConnectionView
      state={{ kind: "unavailable", reason: "not-configured" }}
      onBack={() => router.push("/")}
      onOpenDemo={() => router.push("/demo")}
    />
  );
}
