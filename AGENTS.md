# AGENTS.md

Guide for coding agents. Two jobs: operating Raven for a user, and changing its code.

## A. Installing and operating Raven for a user

Raven is a self-hosted email service (sequences, broadcasts, event triggers) that sends through Resend or through
an SMTP mailbox (Resend is optional). Full docs are in `README.md`.

1. **Install** (Docker): `cp .env.example .env`, set `RAVEN_ADMIN_PASSWORD` in `.env`, then
   `docker compose up -d --build`. Check `curl http://localhost:8787/health`. It starts in log mode
   (`RAVEN_SEND_MODE=log`): nothing is really sent, so it is safe to experiment.
2. **Create an API key** inside the container:
   `docker compose exec raven node src/cli.ts create_api_key '{"name":"agent","can_send":false}'`.
   The key (`rvn_...`) is printed once. Give agents a key without `can_send`.
3. **Use it** over MCP (`POST /mcp`, `Authorization: Bearer <key>`) or REST (`POST /api/<operation>`).
   `GET /api` lists every operation with its JSON schema; `node src/cli.ts ops` lists them in a shell.
4. **Set up a company**: `save_project`, then either Resend (`connect_email`, which needs an all-companies key
   with send rights, then `add_domain`, tell the user which DNS records to add, `verify_domain`) or an SMTP
   mailbox, which only the user can connect, in the dashboard. `email_status` returns `next_steps`; follow them.
5. **Build a flow**: `create_email`, `create_campaign`, `create_trigger`, `preview_campaign`, `send_test`.
   People are subscribers (they signed up) or prospects (imported for cold email); normal campaigns reach subscribers only.

Rules for operating:

- Never go live on your own. Switching to `RAVEN_SEND_MODE=live` (`resend` is the older name for the same
  thing), activating a campaign and deleting a company are the user's decisions. Draft, preview, test, then ask.
- Never print, log or commit secrets: Resend keys, mailbox passwords, `rvn_` keys, `RAVEN_SECRET`, the admin password.
- Never change `RAVEN_SECRET` on a running install; it breaks unsubscribe and tracking links, saved Resend keys and mailbox passwords.
- Cold email only through channel `"cold"` (a cold sequence, sent from a mailbox set up for it, never Resend).
  Never activate a cold sequence or import a prospect list unless the user asked you to. Never ask the user for
  a mailbox password: they enter it in the dashboard, and the operations that take it (`connect_mailbox`,
  `test_mailbox`, `remove_mailbox`, `set_default_connection`) are refused for API keys. Never put prospects in
  a normal campaign; the user is responsible for the law in each recipient's country.
- For a different cold email per person, make the campaign's emails a frame (`"format":"text"`, subject `{{subject_1}}`, body `{{email_1}}`)
  and write each person's full text into their `vars` with `import_prospects`. Show the user the texts before you `enroll`: enrolling into
  an active campaign sends them without another approval. Details: "A different email for each company" in `README.md`.
- Use `preview_campaign` and `preview_email` before activating; use `list_messages` with
  `status: "held"` to find emails waiting on missing variables.

## B. Working on the code

- Node 24+, TypeScript run directly (`node src/server.ts`), no build step. `npm ci`, `npm run typecheck`,
  `npm test`, `npm run dev` (log mode with watch).
- Layout: `src/ops.ts` (every operation, defined once: REST, MCP and CLI all use it), `src/core.ts`
  (business logic, worker), `src/connect.ts` and `src/resend.ts` (company email connection),
  `src/transport.ts` (sending: Resend or SMTP), `src/mailbox.ts` (SMTP and IMAP protocol code) and `src/mailboxes.ts`
  (mailboxes, prospects, replies, polling), `src/tracking.ts` (open and click tracking, UTM tags), `src/rules.ts` (sequence conditions and windows), `src/server.ts` (HTTP),
  `src/mcp.ts`, `src/db.ts` (SQLite via `node:sqlite`), `public/` (dashboard, plain JS), `test/`.
- Add a capability as an operation in `src/ops.ts` with a zod input, then use it from the dashboard.
  Keep the operations table in the README in step.
- Tests must never reach the network: swap the transport with `setTransport`, and the mailbox login check and inbox
  reader with `setChecker` and `setFetcher` (`src/mailboxes.ts`).
- Keep docs, examples and fixtures generic (acme, example.com). No real customer or personal data.
- Do not commit `.env` files, databases or anything under `data/`.
