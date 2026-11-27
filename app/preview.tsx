"use client";
import { useRouter } from "next/navigation";
import { EntryScreen } from "../components/EntryScreen";
export function EntryPreview() {
  const router = useRouter();
  return (
    <EntryScreen
      onOpenLive={() => router.push("/connect")}
      onOpenDemo={() => router.push("/demo")}
      onOpenDevelopers={() => router.push("/developers")}
    />
  );
}
