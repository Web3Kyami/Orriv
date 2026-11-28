import { notFound } from "next/navigation";
import { ConnectEntry } from "../../components/ConnectEntry";

export default function ConnectPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <ConnectEntry />;
}
