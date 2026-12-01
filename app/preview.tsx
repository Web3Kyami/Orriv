"use client";
import { useRouter } from "next/navigation";
import { EntryScreen } from "../components/EntryScreen";
export function EntryPreview({ liveAvailable }: { liveAvailable: boolean }) {
  const router = useRouter();
  return (
    <EntryScreen
      liveAvailable={liveAvailable}
      onOpenLive={() => router.push("/connect")}
      onOpenDemo={() => router.push("/demo")}
      onOpenDevelopers={() => router.push("/developers")}
    />
  );
}
