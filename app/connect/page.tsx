import { notFound } from "next/navigation";
import { ConnectEntry } from "../../components/ConnectEntry";

export default function ConnectPage() {
  if (process.env.NODE_ENV === "production" && (process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET !== "true" || process.env.NEXT_PUBLIC_ORRIV_SESSION_ENABLED !== "true")) notFound();
  return <ConnectEntry />;
}
