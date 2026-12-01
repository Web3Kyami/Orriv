import { notFound } from "next/navigation";
import Link from "next/link";
export default async function DevelopersPage({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string }>;
}) {
  if ((process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET !== "true")) notFound();
  const requested = (await searchParams).returnTo;
  const destinations: Record<string, string> = {
    "contracts/new": "/demo/w/northstar/contracts/new",
    contracts: "/demo/w/northstar/contracts",
    developers: "/demo/w/northstar/developers",
  };
  const returnHref =
    requested && Object.hasOwn(destinations, requested)
      ? destinations[requested]
      : "/";
  return (
    <>
      <Link className="entry-brand" href="/">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        orriv
      </Link>
      <main className="public-guide">
        <Link className="text-link" href={returnHref}>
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
