# Contributing

Thanks for helping. Bug reports, fixes, docs and focused features are welcome.

## Setup

Node 24 or newer (it runs TypeScript directly, no build step).

```bash
git clone https://github.com/roybs2/raven.git && cd raven
npm ci
npm run dev        # log mode, dashboard on http://localhost:8787 (set RAVEN_ADMIN_PASSWORD first)
npm run typecheck
npm test
```

Tests use `node --test`. Nothing in the tests calls Resend or a mail server; the transport is swapped for a fake with
`setTransport`, and the mailbox login check and inbox reader with `setChecker` and `setFetcher` in `src/mailboxes.ts`.

## Pull requests

- One change per pull request, with a short description of why.
- Run `npm run typecheck` and `npm test` before pushing; CI runs both and a Docker build.
- Add or update a test for behaviour changes.
- Every operation is defined once in `src/ops.ts` and shows up in the REST API, MCP and the CLI. New
  capabilities should be an operation first, then a dashboard screen.
- If you change an operation, an environment variable or a default, update the README tables (the operations table also marks
  which operations are dashboard-only: a `personOnly` operation, used for anything that handles mailbox passwords).
- Keep examples generic (acme, example.com); no real addresses, hosts or customer data.
- Do not commit secrets, `.env` files, databases or real customer data.

## Other email providers

Raven sends through Resend or through an SMTP mailbox (`src/mailbox.ts`, `src/mailboxes.ts`). Microsoft 365 is not supported yet because its IMAP
needs OAuth, and an adapter for another provider's own API is a welcome contribution, though there is no plan or promise to add one. Know the size of it before you start:

1. **Sending** is one function: the `Transport` type in `src/transport.ts` takes an `OutgoingEmail`
   and returns a provider id or an error (with a retry flag). A message with a mailbox goes by SMTP, any other by Resend, with no fallback.
2. **Delivery events** are Resend-specific: the `/webhooks/resend` route in `src/server.ts` verifies a
   Svix signature and `handleResendEvent` in `src/core.ts` maps Resend event types and payloads to
   message status. A different provider needs its own route, signature check and mapping. (SMTP mail gets its stats from
   Raven's own tracking links and from the mailbox's inbox instead.)
3. **Connecting an account** (key check, domains and DNS records, creating the webhook) lives in
   `src/resend.ts` and `src/connect.ts`.

A send-only adapter (step 1 alone) works, but there would be no delivered, opened, clicked or bounced
data, and bounces and complaints would not stop mail to a contact automatically. Cold email must never be routed through a provider
that forbids it; it only goes through a mailbox. Please open an issue to discuss the design before a large pull request.

## Conduct

Be kind and assume good faith. Keep discussion about the work.
