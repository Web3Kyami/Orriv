# Orriv frontend preview

Local development preview of the Orriv workspace. This revision does not connect a wallet, read Diana, sign approvals, broadcast transactions, or establish contract protection.

## Run locally

Tested with Node.js 26.7.0 and npm 11.19.0. Install the pinned dependencies with `npm ci`, then run `npm run dev` and open the local URL printed by Next.js.

- `/` opens the entry screen.
- `/demo` opens an isolated workspace in this browser tab. It uses session storage and never calls a wallet or RPC. Settings can restore the original fixture.
- `/connect` reports that live connection is unavailable. `/app` and its nested paths redirect here before rendering workspace content.
- `/developers` describes integration requirements. A tested contract integration example is pending.

The preview routes deliberately return 404 in production. `npm run build` checks production compilation; it does not enable or deploy the preview.

## Checks

Run `npm run typecheck`, `npm run test:frontend`, and `npm run build`. Model tests exercise simulation state only. They do not prove contract enforcement, signature validity, or live authorization.

The workspace includes persistent responsive navigation, filtered-list return with scroll and focus recovery, proposal review, distinct signer approvals, executor actions, lifecycle history, policy and signer governance, dedicated policy and registered signer forms, contract address validation with honest verification-unavailable recovery, and reset. Dialogs support keyboard containment, safe cancellation and reduced motion. Simulation outcomes are local state changes. They are not blockchain receipts, hashes, or evidence of a deployed application.

Reusable presentation components also cover connection and access states, workspace setup, nullable workspace records, loading and stale reads, exact approval review, pending or unknown submission, and receipt plus target-state verification. They accept caller-supplied evidence and actions. The demo uses shared workspace and form views while retaining its own state controllers. Missing data stays unverified; a confirmed receipt alone never displays verified execution.

Live onboarding, target linking, provider signing, scoped execution, authenticated APIs, verified deployment commands and audit evidence require the real backend and Diana integration. Setup callbacks must provide an authorized workspace and reconcile ambiguous creation before retrying; durable duplicate prevention requires the backend's creation ledger. Live shell context and network labels must come from verified application state. Prepared components do not enable live routes or establish these integrations.

Font and icon licenses and attribution are in `public/licenses/`.
