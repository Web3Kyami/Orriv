import { notFound } from "next/navigation";
import { EntryPreview } from "./preview";

export default function Page() {
  if ((process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET !== "true")) notFound();
  return <EntryPreview liveAvailable={process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_ORRIV_SESSION_ENABLED === "true"} />;
}
