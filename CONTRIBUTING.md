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

Tests use `node --test`. Nothing in the tests calls Resend; the transport is swapped for a fake.

## Pull requests

- One change per pull request, with a short description of why.
- Run `npm run typecheck` and `npm test` before pushing; CI runs both and a Docker build.
- Add or update a test for behaviour changes.
- Every operation is defined once in `src/ops.ts` and shows up in the REST API, MCP and the CLI. New
  capabilities should be an operation first, then a dashboard screen.
- If you change an operation, an environment variable or a default, update the README tables.
- Do not commit secrets, `.env` files, databases or real customer data.

## Email providers other than Resend

Raven supports Resend only today, and there is no plan or promise to add others. A provider adapter
is a welcome contribution. Know the size of it before you start:

1. **Sending** is one function: the `Transport` type in `src/transport.ts` takes an `OutgoingEmail`
   and returns a provider id or an error (with a retry flag).
2. **Delivery events** are Resend-specific: the `/webhooks/resend` route in `src/server.ts` verifies a
   Svix signature and `handleResendEvent` in `src/core.ts` maps Resend event types and payloads to
   message status. A different provider needs its own route, signature check and mapping.
3. **Connecting an account** (key check, domains and DNS records, creating the webhook) lives in
   `src/resend.ts` and `src/connect.ts`.

A send-only adapter (step 1 alone) works, but there would be no delivered, opened, clicked or bounced
data, and bounces and complaints would not stop mail to a contact automatically. Please open an
issue to discuss the design before a large pull request.

## Conduct

Be kind and assume good faith. Keep discussion about the work.
