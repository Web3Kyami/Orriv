import { notFound } from "next/navigation";
import Link from "next/link";
export default function ConnectPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return (
    <div className="entry">
      <Link className="entry-brand" href="/">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        orriv
      </Link>
      <main className="entry-main">
        <div className="entry-content">
          <h1>Live connection unavailable</h1>
          <p>
            Wallet connection is not available yet. No account is connected.
          </p>
          <div className="entry-actions">
            <Link className="button" href="/demo">
              Try simulation
            </Link>
            <Link className="button secondary" href="/">
              Back
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
