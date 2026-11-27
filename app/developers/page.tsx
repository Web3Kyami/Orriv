import { notFound } from "next/navigation";
import Link from "next/link";
export default function DevelopersPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return (
    <>
      <Link className="entry-brand" href="/">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        orriv
      </Link>
      <main className="public-guide">
        <Link className="text-link" href="/">
          Back
        </Link>
        <h1>Developer quickstart</h1>
        <section>
          <h2>Integration requirements</h2>
          <p>
            Deploy a compatible target contract. Link the protected authority,
            register independent keys and verify policy enforcement on Diana
            testnet.
          </p>
        </section>
        <section>
          <h2>Integration example</h2>
          <p className="muted">
            The verified integration example is not available yet.
          </p>
        </section>
        <Link className="button" href="/">
          Open Orriv
        </Link>
      </main>
    </>
  );
}
