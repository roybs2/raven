<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
  <img alt="Raven: Agent-first email campaigns. Self-hosted." src="assets/banner-light.svg" width="100%">
</picture>

**Self-hosted email for welcome sequences, newsletters, broadcasts and event triggers.**
Built so an AI agent can set it all up, and a person stays in charge of switching it on.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-24%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-server-7c3aed)](#let-your-agent-use-it)
[![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)](#quickstart)
[![CI](https://github.com/roybs2/raven/actions/workflows/ci.yml/badge.svg)](https://github.com/roybs2/raven/actions/workflows/ci.yml)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Quickstart](#quickstart) · [Agents (MCP)](#let-your-agent-use-it) · [How-tos](#how-tos) · [API](#api-reference) · [Docker](#docker-operations) · [FAQ](#faq-and-troubleshooting)

<img alt="Raven demo: an agent builds a welcome sequence and a signup event sends the first email" src="assets/demo.gif" width="90%">

</div>

> **Sending:** real sending needs either a [Resend](https://resend.com) account or an **SMTP mailbox** (for
> example a Google account with an app password). Resend is optional. Trying Raven in **log mode** needs
> neither: it records what would be sent and sends nothing. See [Email providers](#email-providers).

## Contents

- [Why Raven](#why-raven)
- [What you get](#what-you-get)
- [How it works](#how-it-works)
- [Quickstart](#quickstart)
- [Email providers](#email-providers)
- [Keys and secrets](#keys-and-secrets)
- [Let your agent use it](#let-your-agent-use-it)
- [How-tos](#how-tos)
  - [Connect an SMTP mailbox](#connect-an-smtp-mailbox)
  - [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them)
  - [UTM tags](#utm-tags)
  - [Subscribers and prospects](#subscribers-and-prospects)
  - [Cold email](#cold-email)
  - [A different email for each company](#a-different-email-for-each-company)
  - [Replies](#replies)
- [API reference](#api-reference)
- [Environment variables](#environment-variables)
- [Connect your app](#connect-your-app)
- [Docker operations](#docker-operations)
- [Development](#development)
- [Architecture](#architecture)
- [Security notes](#security-notes)
- [Limits](#limits)
- [FAQ and troubleshooting](#faq-and-troubleshooting)
- [Contributing](#contributing) and [License](#license)

## Why Raven

Lifecycle email usually means a vendor UI, a pile of automations nobody can read, and code changes for every new
email. Raven keeps all of it as data behind one set of operations. The same operations are the REST API, the MCP
server for agents, the CLI and the dashboard, so an agent and a person always see the same system.

- **Agent-first.** Every capability is an MCP tool with a JSON schema. Agents draft; people approve.
- **Data, not code.** Emails, sequences, triggers and audiences are rows you can create, preview and change at runtime.
- **One call from your app.** `track_event` is the only thing your product has to know about.
- **Small to run.** One Node process, one SQLite file, one Docker volume.
- **Many companies in one install.** Each company has its own sender, contacts, emails, keys and, if you like, its own Resend account or SMTP mailbox.
- **Resend or plain SMTP.** Send through Resend, through your own mailbox, or both (per company and per campaign).

## What you get

| Feature | What it does |
| --- | --- |
| Sequences | Emails sent one after another with delays, with conditions, variants, send windows, gaps, expiry and exit rules |
| Broadcasts | One email to everyone matching tags, now or at a set time |
| Triggers | `event -> action`: enroll in or remove from a sequence, add or remove a tag |
| Variables | `{{name}}`, `{{plan}}`, `{{var \| fallback}}`; a missing variable **holds** the email instead of sending a gap |
| Previews and tests | Render an email or a whole sequence for a sample contact; send `[TEST]` copies |
| SMTP mailboxes | Send from your own mailbox (Google or any SMTP host) instead of, or next to, Resend. Entered by a person in the dashboard |
| Delivery stats | Delivered, opened, clicked, bounced, complained: from the Resend webhook, or over SMTP from Raven's own tracking and the mailbox's inbox |
| Tracking and UTM tags | Open and click counting for SMTP mail; `utm_` tags on links for Resend and SMTP |
| Prospects and cold sequences | Import people who did not sign up and write to them in a slow, capped cold sequence that stops when they reply |
| Personal cold email | An agent can write a completely different email for each prospect in one campaign: see [how](#a-different-email-for-each-company) |
| Replies | Replies and bounces read from a mailbox over IMAP; a reply stops a cold sequence |
| Unsubscribe | Link and `List-Unsubscribe` headers on every email; permanent bounces and complaints stop mail to that contact |
| Files | Upload once; attach to emails or link to them |
| Companies | Several isolated companies per install, each with scoped API keys |
| Approval model | Keys without send rights can draft but not activate |

<p align="center">
  <img alt="Dashboard overview" src="assets/screenshot-overview.png" width="32%">
  <img alt="A company page with its email connection" src="assets/screenshot-company.png" width="32%">
  <img alt="A campaign with its steps and stats" src="assets/screenshot-campaign.png" width="32%">
</p>

## How it works

```mermaid
flowchart LR
  app["Your app<br/>track_event"] -->|REST| raven
  agent["AI agent<br/>MCP tools"] -->|MCP| raven
  person["You<br/>dashboard"] -->|browser| raven
  subgraph raven["Raven (one process, SQLite)"]
    trig["Triggers"] --> seq["Sequences and broadcasts"]
    seq --> q["Queue and worker<br/>rules, caps, windows"]
  end
  q -->|send| resend["Resend"]
  q -->|send| smtp["Your SMTP mailbox"]
  resend --> inbox(("Inbox"))
  smtp --> inbox
  resend -.->|"webhook: delivered, opened, bounced"| raven
  smtp -.->|"open and click links, IMAP: replies, bounces"| raven
```

1. Your app (or an agent) reports `track_event("signup", email, vars)`.
2. A **trigger** for that event enrolls the contact in a **sequence**.
3. The worker (every 15 s and right after any change) sends each email when it is due, after checking the rules,
   the send window and the daily cap against the contact's current tags and variables.
4. Resend delivers it and reports back through a **webhook**; Raven records delivered, opened, clicked, bounced. Mail sent through an SMTP mailbox is tracked differently: see [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them).

Vocabulary: a **company** is called a **project** in the API (the `project` field is its slug).

## Quickstart

You need Docker with Compose. No account is needed to try it.

```bash
git clone https://github.com/roybs2/raven.git
cd raven
cp .env.example .env
```

Edit `.env` and set a dashboard password, for example `RAVEN_ADMIN_PASSWORD=change-me-please`. Leave the rest.
Then:

```bash
docker compose up -d --build
curl http://localhost:8787/health
# {"ok":true,"send_mode":"log"}
```

Open <http://localhost:8787>, log in with the password, and add a company on the **Companies** page.
You are in **log mode** (`RAVEN_SEND_MODE=log`): emails are recorded as sent and nothing leaves your machine.

Create an API key and report an event:

```bash
docker compose exec raven node src/cli.ts create_api_key '{"name":"demo"}'
# {"key": "rvn_...", "note": "Shown once. Store it now."}
export RAVEN_KEY=rvn_...   # paste the key
curl -X POST http://localhost:8787/api/save_project -H "Authorization: Bearer $RAVEN_KEY" \
  -H "Content-Type: application/json" -d '{"slug":"acme","name":"Acme","from_email":"hello@example.com"}'
curl -X POST http://localhost:8787/api/track_event -H "Authorization: Bearer $RAVEN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"project":"acme","email":"dana@example.com","name":"Dana","event":"signup"}'
```

(The key from `create_api_key` above has no `project` and no `can_send`: it is an all-companies key without send rights, which is
enough to create a company and report events.)

### Going live

Real sending needs a **Resend account** ([resend.com](https://resend.com)) and a domain you control, **or** an SMTP mailbox
(see [Connect an SMTP mailbox](#connect-an-smtp-mailbox); then skip steps 2 to 4 below). Most of this can also be done by an
agent; see [Let your agent use it](#let-your-agent-use-it). Mailbox passwords are the exception: only a person enters them, in the dashboard.

1. **Own domain and automatic HTTPS (recommended).** Point a DNS `A` record such as `raven.example.com` at your server, open ports 80 and 443,
   and in `.env` set:
   ```bash
   RAVEN_DOMAIN=raven.example.com
   ```
   Then start with the bundled Caddy service, which gets and renews the certificate:
   ```bash
   docker compose --profile https up -d --build
   ```
   Resend only delivers webhooks to a public `https` address, and unsubscribe links in your emails need your public address, which is `https://` plus this domain.
   Open and click tracking over SMTP needs that public address too (see [`RAVEN_BASE_URL`](#environment-variables)).
   Using your own reverse proxy instead? Set only `RAVEN_BASE_URL=https://raven.example.com`.
2. **Resend key.** Create an API key in Resend ([API keys](https://resend.com/api-keys)). Either connect it per company in the dashboard
   (company page, **Email connection**, step 1) or set `RESEND_API_KEY` in `.env` for all companies. See [Keys and secrets](#keys-and-secrets).
3. **Sender domain.** On the company page, step 2 shows the DNS records Resend needs for the sender's domain. Add them at your DNS provider and click **Check DNS now**.
4. **Delivery webhook.** With a full-access key on an `https` Raven, step 3 creates it for you. Otherwise see [Delivery stats](#delivery-stats-the-resend-webhook).
5. **Send mode.** Set `RAVEN_SEND_MODE=live` in `.env` and run `docker compose up -d` again. (`resend` is still accepted and means the same: it is the one switch for Resend, SMTP and IMAP.)
6. Send a test from the company page (step 4), then activate a campaign.

`email_status` (or the company page) lists exactly what is still missing under `next_steps`.

## Email providers

| Way to send | Status | Notes |
| --- | --- | --- |
| [Resend](https://resend.com) | **Supported, optional** | Sending, domain and DNS setup, delivery stats through its webhook |
| SMTP mailbox | **Supported** | Any mailbox you can log in to with a username and password: Google (with an app password) and other hosts. Replies and bounces are read over IMAP. See [Connect an SMTP mailbox](#connect-an-smtp-mailbox) |
| Microsoft 365 / Outlook | **Not supported yet** | Its IMAP needs OAuth sign-in, and Raven only does password login |
| Amazon SES, Postmark, Mailgun, SendGrid (their own APIs) | **Not supported** | Needs a code adapter; not planned or promised |
| Log mode | Built in | Records emails as sent without contacting anyone; for trying and testing |

A company sends through **Resend** or through one of its **SMTP mailboxes**; nothing falls back from one to the other. A company with a
Resend key (its own or the server's) keeps using Resend by default. A company with no Resend key at all uses its first mailbox as its
default connection. A person can change the default in the dashboard, and a campaign can pick a mailbox as its sender.
Cold email only ever goes through a mailbox: Resend forbids it, so Raven never uses Resend for it (see [Cold email](#cold-email)).

On the company page, **Connections** are the ways a company can send (Resend, and each mailbox). **Sending domains** and their DNS records are only for addresses that send
through Resend. A mailbox does not need an entry there: its domain's SPF, DKIM and DMARC records come from your mail provider, and the mailbox test checks them.

Resend has a free tier and paid plans; see [Resend's pricing page](https://resend.com/pricing) for current limits and prices.
Check your mailbox provider's own sending limits too. Raven's own daily cap (`RAVEN_DAILY_CAP`, default 80 per rolling 24 hours) is a safety net you should match to your plan: set it in `.env` (`0` = no limit) and run `docker compose up -d`. Each company can also have its own **Daily limit** on its page in the dashboard. Cold email has its own, separate limit per mailbox (see [Cold email](#cold-email)).

**What an adapter for another API involves.** Sending is a single function, the `Transport` type in [`src/transport.ts`](src/transport.ts); it already sends by SMTP
(through [`src/mailbox.ts`](src/mailbox.ts)) or by Resend. A provider with its own API would also need its delivery webhook route in [`src/server.ts`](src/server.ts) and
`handleResendEvent` in [`src/core.ts`](src/core.ts), and a key and domain connection like [`src/resend.ts`](src/resend.ts) and [`src/connect.ts`](src/connect.ts).
A send-only adapter would work for sending but would have no delivery, open or bounce stats, and bounces would not stop mail to a contact automatically.
Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md#other-email-providers).

## Keys and secrets

Six different secrets are involved. They are easy to mix up.

| Secret | What it is | Where it comes from | Who gets it |
| --- | --- | --- | --- |
| **Resend API key** (`re_...`) | Lets Raven send through your Resend account | Resend dashboard, [API keys](https://resend.com/api-keys) | Only Raven: `RESEND_API_KEY` or saved per company (stored encrypted, never shown again) |
| **Resend webhook signing secret** (`whsec_...`) | Proves delivery events really come from Resend | Resend dashboard, Webhooks. Created for you when a company connects a full-access key on an `https` Raven | Only Raven: `RESEND_WEBHOOK_SECRET` or saved per company |
| **Mailbox password** | Lets Raven log in to your SMTP and IMAP mailbox (for Gmail, a 16-character app password) | Your mail provider | Only Raven, and only a person can enter it: in the dashboard, never over the API or MCP. Stored encrypted, never shown again |
| **Raven API key** (`rvn_...`) | Lets an app or agent call Raven | Dashboard **Settings**, or `create_api_key` | Apps and agents; see the table below |
| **`RAVEN_ADMIN_PASSWORD`** | Dashboard login (one shared password) | You choose it, in `.env` | People who may control everything |
| **`RAVEN_SECRET`** | Signs login cookies, unsubscribe links and tracking links, encrypts saved Resend keys and mailbox passwords | You set it, or Raven generates one into `<data>/secret` on first start | Nobody. Back it up with the data |

**Resend key types.** Resend offers *Full access* and *Sending access* keys.

| Resend key | Sending | Domains and DNS shown in Raven | Webhook created automatically |
| --- | --- | --- | --- |
| Full access | Yes | Yes | Yes (on an `https` Raven) |
| Sending access | Yes | No: check domains in Resend yourself | No: create the webhook in Resend and paste its signing secret |

Prefer full access while you set a company up. A sending-only key is a fine choice afterwards, or for a company whose domain you manage elsewhere.

**Raven API key types.** Pick the narrowest one that does the job.

| Key | Created with | Can do | Typical holder |
| --- | --- | --- | --- |
| One company, **no** send rights | `{"name":"acme-app","project":"acme"}` | Report events, manage that company's emails, contacts, campaigns and triggers; pause; send tests only to the company's test recipients. Cannot activate. | The app's backend; an agent that drafts for one company |
| One company, **with** send rights | `..., "can_send": true` | The above, plus activate campaigns, send tests anywhere, retry messages | A trusted automation for that company |
| All companies, no send rights | `{"name":"agent"}` | Create and edit companies and drafts everywhere. Cannot activate, connect email or manage keys. | An agent setting things up for you |
| All companies, **with** send rights | `{"name":"admin","can_send":true}` | Everything: connect email, domains, delete a company, manage keys | Rarely. Treat it like the admin password |

The dashboard acts as an all-companies key with send rights. A key is shown once when created; Raven keeps only its hash.
Revoke with `revoke_api_key` or in **Settings**.

> **Changing `RAVEN_SECRET`** invalidates existing unsubscribe, open and click links in emails already sent and makes saved Resend keys and
> mailbox passwords unreadable (connect those companies and mailboxes again). Set it once, or let Raven generate it, and back it up.

## Let your agent use it

The MCP server is part of Raven: same process, same address, nothing extra to install or run. It lives at `/mcp` on your Raven,
for example `http://localhost:8787/mcp` or `https://raven.example.com/mcp`.

The endpoint is `POST /mcp` (streamable HTTP, stateless) with `Authorization: Bearer <rvn_key>`. Give an agent a key
without send rights. Replace `https://raven.example.com` with your base URL (local: `http://localhost:8787`).

<details>
<summary><b>Claude Code</b> (<a href="https://code.claude.com/docs/en/mcp">docs</a>)</summary>

```bash
claude mcp add --transport http raven https://raven.example.com/mcp \
  --header "Authorization: Bearer $RAVEN_KEY"
```

Or in a project's `.mcp.json` (the `${RAVEN_KEY}` is read from your environment):

```json
{
  "mcpServers": {
    "raven": {
      "type": "http",
      "url": "https://raven.example.com/mcp",
      "headers": { "Authorization": "Bearer ${RAVEN_KEY}" }
    }
  }
}
```
</details>

<details>
<summary><b>Claude Desktop</b> (<a href="https://modelcontextprotocol.io/docs/develop/connect-local-servers">docs</a>)</summary>

The desktop config file only starts local programs, so a remote server goes through the third-party
[`mcp-remote`](https://github.com/geelen/mcp-remote) bridge (needs Node). Edit `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows: `%APPDATA%\Claude\claude_desktop_config.json`), then restart the app:

```json
{
  "mcpServers": {
    "raven": {
      "command": "npx",
      "args": ["mcp-remote", "https://raven.example.com/mcp", "--header", "Authorization: Bearer ${RAVEN_KEY}"],
      "env": { "RAVEN_KEY": "rvn_..." }
    }
  }
}
```

On Windows, spaces inside `args` are a known problem for `mcp-remote`; its README suggests `"Authorization:${AUTH_HEADER}"` with `"AUTH_HEADER": "Bearer rvn_..."` in `env`.
This bridge is not tested by the Raven project.
</details>

<details>
<summary><b>Cursor</b> (<a href="https://cursor.com/docs/mcp">docs</a>)</summary>

`.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` for all projects. The key is read from your environment:

```json
{
  "mcpServers": {
    "raven": {
      "url": "https://raven.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:RAVEN_KEY}" }
    }
  }
}
```
</details>

<details>
<summary><b>VS Code</b> (<a href="https://code.visualstudio.com/docs/copilot/customization/mcp-servers">docs</a>)</summary>

`.vscode/mcp.json` in your workspace. The key is asked for once instead of being stored in the file:

```json
{
  "inputs": [
    { "type": "promptString", "id": "raven-key", "description": "Raven API key", "password": true }
  ],
  "servers": {
    "raven": {
      "type": "http",
      "url": "https://raven.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:raven-key}" }
    }
  }
}
```

VS Code's documentation marks parts of this file format as changing; check the [reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) if it does not load.
</details>

<details>
<summary><b>Codex CLI</b> (<a href="https://learn.chatgpt.com/docs/extend/mcp?surface=cli">docs</a>)</summary>

In `~/.codex/config.toml`; the token is read from an environment variable:

```toml
[mcp_servers.raven]
url = "https://raven.example.com/mcp"
bearer_token_env_var = "RAVEN_KEY"
```

Then `export RAVEN_KEY=rvn_...` before starting Codex.
</details>

<details>
<summary><b>Gemini CLI</b> (<a href="https://geminicli.com/docs/tools/mcp-server/">docs</a>)</summary>

```bash
gemini mcp add --transport http --header "Authorization: Bearer $RAVEN_KEY" raven https://raven.example.com/mcp
```

Or in `settings.json`:

```json
{
  "mcpServers": {
    "raven": {
      "httpUrl": "https://raven.example.com/mcp",
      "headers": { "Authorization": "Bearer rvn_..." }
    }
  }
}
```
</details>

<details>
<summary><b>Any HTTP client</b></summary>

MCP is JSON-RPC over HTTP. Raven answers with plain JSON, so `curl` works:

```bash
curl -s https://raven.example.com/mcp \
  -H "Authorization: Bearer $RAVEN_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Or skip MCP: every operation is also `POST /api/<operation>` with a JSON body, and `GET /api` lists them with JSON schemas.
</details>

Other clients that accept a remote HTTP server with a header work the same way; check their documentation for the file format.
The **Settings** page shows copy-paste snippets with your own URL filled in.

### The approval model

Agents **draft**; a person (or a key with send rights) **activates**.

- Nothing sends until a campaign is activated. A key without `can_send` cannot activate, and can send tests only to the company's test recipients.
- If a key without send rights changes the steps or sender of a *running* sequence, the sequence pauses until someone approves it again.
- Any key may pause.
- Connecting a mailbox is not available to agents or API keys at all; only a person does it in the dashboard. An agent never needs, and should never ask for, a mailbox password.
- Agents should use `preview_campaign` and `send_test` before asking for approval.

### Prompts to give an agent

<details>
<summary><b>Set up a company</b></summary>

```text
Use the Raven MCP tools. Create a company "Acme" with slug acme, sending from hello@example.com
as "Acme". Test recipients: me@example.com. Then run email_status and tell me exactly which
steps I have to do myself (Resend key and DNS records, or connecting a mailbox in the dashboard). Do not delete anything.
```
</details>

<details>
<summary><b>Build a welcome sequence</b></summary>

```text
In Raven, company acme: write three short welcome emails (day 0, day 2, day 7) for people who sign up.
Use {{first_name | there}} in the greeting. Create them as a sequence, add a trigger so the "signup" event
enrolls people, preview the sequence for a sample contact, and send me a test of the first email.
Do NOT activate it: tell me what you built and wait for my approval.
```
</details>

<details>
<summary><b>Write personal cold emails</b></summary>

```text
In Raven, company acme: prepare a cold campaign for kitchen studios. Find 5 companies that fit, with a public business
address, and read each one's website. For each, write a short email about something specific you saw there, plus one
follow-up. Make the campaign emails {{email_1}} and {{email_2}} in text format with the subject {{subject_1}}.
Show me all the texts first. Do NOT import, enroll or activate anything until I approve.
```
See [A different email for each company](#a-different-email-for-each-company). Connect the cold mailbox in the dashboard first.
</details>

<details>
<summary><b>Check why an email was held</b></summary>

```text
In Raven, company acme: list messages with status "held". For each, say which variable is missing
and which contact it is for. Do not change any contact; list what I need to provide.
```
</details>

<details>
<summary><b>Weekly report</b></summary>

```text
In Raven, company acme: call stats for the last 7 days and list_campaigns. Summarize sends, opens, clicks,
bounces and any failed or held messages in a short plain list, and flag anything that looks wrong.
```
</details>

## How-tos

Each task can be done in the dashboard or through the API/MCP. API calls are `POST /api/<operation>`
(shown as JSON bodies); an agent calls the tool of the same name. All examples assume `Authorization: Bearer $RAVEN_KEY`.

<details>
<summary><b>Add, edit and remove a company</b></summary>

**Dashboard:** **Companies** page: add a company (name, slug, default sender), click one to edit it, or remove it.

**API:**
```json
// save_project (creates, or updates if the slug exists)
{"slug":"acme","name":"Acme","from_email":"hello@acme-mail.example.com","from_name":"Acme",
 "reply_to":"support@example.com","footer":"Acme Inc, 1 Main St, Springfield",
 "test_recipients":["me@example.com"],"daily_cap":50}
```
The footer (a postal address line) is added to every email. `slug`: lowercase letters, digits and dashes. Only an all-companies key can create or change companies.

**Remove:** `delete_project` with `{"project":"acme","confirm":"acme"}` deletes the company, its contacts, emails, campaigns, files, history and API keys, and tries
to delete its webhook in Resend. It cannot be undone and needs an all-companies key with send rights.
</details>

<details>
<summary><b>Connect a company's email through Resend (key, domain, webhook)</b></summary>

To send from your own mailbox instead, see [Connect an SMTP mailbox](#connect-an-smtp-mailbox).

**Dashboard:** open the company page. The **Email connection** section has numbered steps:

1. **Resend API key.** Paste a key. Raven checks it, stores it encrypted, and never shows it again. Without one, the company uses the server's `RESEND_API_KEY`.
2. **Domain DNS records.** Raven registers the sender's domain in Resend and lists the records (with copy buttons). Add them at your DNS provider, then click **Check DNS now**. DNS can take minutes to hours.
3. **Delivery webhook.** Created for you when Raven has a public `https` address and a full-access key; otherwise create it in Resend (events: `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`, `email.failed`) for the address shown and paste its signing secret.
4. **Test.** Send a test email.

**API / agent:**
```json
// connect_email: needs an all-companies key with send rights
{"project":"acme","resend_api_key":"re_..."}
// add_domain, then, after the DNS records are in place:
{"project":"acme"}
// verify_domain
{"project":"acme"}
// email_status: key source, domain status, DNS records, webhook, next_steps
{"project":"acme"}
```
`disconnect_email` removes the company's key and webhook (it falls back to the server key). If you made the webhook yourself, pass its secret as `webhook_secret` to `connect_email`.
</details>

<details>
<summary><b>Extra senders (more than one from address)</b></summary>

A company has a default sender and may have more, for example a second domain. Each campaign picks one by key. A connected mailbox is also a sender, with the key `mailbox-<id>` (`list_projects` shows `all_senders`).

```json
// save_project: senders replaces the whole list of extra senders
{"slug":"acme","senders":[{"key":"support","from_email":"support@mail.example.com","from_name":"Acme Support"}]}
// create_campaign / update_campaign: "sender":"support"   (omit or "default" for the main sender)
```
Every Resend sender's domain must be verified in Resend (`email_status` lists each domain); a mailbox sender is checked when the mailbox is connected. A sender still used by a campaign cannot be removed.
</details>

<details>
<summary><b>Contacts</b></summary>

A contact has an email, a name, tags and free-form `vars` (for example `plan`, `channel`, `timezone`). Variables are usable in emails as `{{plan}}`. A contact is a **subscriber** or a **prospect**; see [Subscribers and prospects](#subscribers-and-prospects).

```json
// save_contact: vars are merged (null removes a key), tags are added, remove_tags are removed
{"project":"acme","email":"dana@example.com","name":"Dana","vars":{"plan":"pro"},"tags":["trial"],"remove_tags":["lead"]}
// list_contacts: filter by tag, status, kind (subscriber | prospect), search text
{"project":"acme","tag":"trial","status":"subscribed","kind":"subscriber"}
// get_contact, set_contact_status (subscribed | unsubscribed), delete_contact
```
Status is one of `subscribed`, `unsubscribed`, `bounced`, `complained`. Only subscribed contacts receive mail, and normal campaigns reach subscribers only. Keep tags such as `customer` or `has_order` current from your app so sequence rules can use them.
The dashboard has the same on its **Contacts** page.
</details>

<details>
<summary><b>Emails and variables (and held emails)</b></summary>

An email has a subject and a body in `text`, `markdown` or `html`.

```json
{"project":"acme","name":"Welcome 1","subject":"Welcome, {{first_name | there}}","format":"markdown",
 "body":"Hi {{first_name | there}},\n\nHere is your guide: {{guide_url}}\n"}
```

- `{{name}}`, `{{first_name}}`, `{{email}}` and any contact var work. `{{var | fallback}}` sets a default.
- **A variable with no fallback that the contact lacks holds the email** (status `held`) instead of sending it with a gap. Fix the contact
  (`save_contact`, or a later `track_event` with the var) and the held email goes out. Use this on purpose for facts that must be right, like a link or plan.
- `{{unsubscribe_url}}` is available; an unsubscribe footer is always added.
- `preview_email` renders for a contact or sample vars and reports missing vars. It also accepts `project` + `subject` + `body` to preview a draft.
- Find held emails with `list_messages` and `{"project":"acme","status":"held"}`.
- Changes to an email apply to future sends, including in running campaigns.
</details>

<details>
<summary><b>Sequences and their rules</b></summary>

```json
// create_campaign (a draft)
{"project":"acme","name":"Welcome","kind":"sequence",
 "steps":[{"email_id":1},{"email_id":2,"delay_minutes":2880},{"email_id":3,"delay_minutes":7200}]}
// create_trigger: when "signup" arrives, enroll
{"project":"acme","event":"signup","action":"enroll","campaign_id":1}
// preview_campaign, send_test, then activate_campaign
```
`delay_minutes` waits after enrollment (first step) or after the previous step was sent (1440 = one day). You can also `enroll` people by hand, by email or by tags, and `unenroll` one.

Everything below is optional. Rules are checked when each email is **due** (not when someone is enrolled), against the contact's current tags and vars, so keep them up to date through `track_event` / `save_contact`.

| Rule | Where | What it does |
| --- | --- | --- |
| Conditions | Step: `skip_if`, `only_if` with `{tags_any, tags_all, exclude_tags, vars_equals, vars_set}` | Skip a step, or send it only for matching contacts. A skipped step moves on to the next one. After a skip, the next step's `delay_minutes` counts from when the skipped step was due (after a send, from the send). A skip is logged as the contact event `raven.step_skipped` |
| Variants | Step: `variants: [{when, email_id, add_tags}]` | The first match is sent, otherwise the step's `email_id`. Leave out `email_id` to skip the step when nothing matches |
| `add_tags` | Step or variant | Tags added when the email is sent, so later steps can test which branch went out |
| Send window | Campaign: `window: {from, to, timezone, days}`; a step can override it or use `"any"` | Due mail waits until the window opens. Overnight windows work. `timezone: "contact"` reads the contact's `vars.timezone` (UTC if none) |
| `min_gap_minutes` | Campaign | Minimum time between two emails of the campaign to one contact |
| `expire_minutes` | Step | Skip rather than send later than this after the step fell due |
| `exit_if`, `max_age_days` | Campaign | Stop a contact's sequence, also for an email already queued |
| Daily cap | `RAVEN_DAILY_CAP` (default 80 per rolling 24 h, 0 = off) and per company `daily_cap` | Excess mail stays queued and goes out oldest first. `stats` shows `send_limits` |

```json
{"window":{"from":"09:00","to":"17:00","timezone":"America/New_York","days":["mon","tue","wed","thu","fri"]},
 "min_gap_minutes":1440, "exit_if":{"tags_any":["customer"]}, "max_age_days":30}
```
Step example: `{"email_id":2,"delay_minutes":2880,"skip_if":{"tags_any":["connected"]},"variants":[{"when":{"vars_equals":{"channel":"WhatsApp"}},"email_id":5}],"expire_minutes":720}`.

`preview_campaign` (and the dashboard's "Preview for a sample contact") shows what a sample contact would get, step by step: sent or skipped (and why), which variant, the rendered subject, missing vars, the window.
Dashboard: **Campaigns**, then the sequence, with steps and rules editable on the page.
</details>

<details>
<summary><b>Broadcasts and newsletters</b></summary>

```json
// create_campaign: one email to an audience; empty audience = every subscribed contact
{"project":"acme","name":"March news","kind":"broadcast","email_id":4,
 "audience":{"tags_any":["newsletter"],"exclude_tags":["customer"]},"scheduled_at":"2026-03-01T09:00:00Z"}
// activate_campaign: schedules it (optional "send_at" overrides), or sends now if no time is set
{"campaign_id":2}
```
A broadcast cannot change once it has started sending. `pause_campaign` unschedules or pauses it.
Let people join with a trigger: event `newsletter_optin` -> action `tag` -> tag `newsletter`.
</details>

<details>
<summary><b>Triggers</b></summary>

A trigger maps an event name (from `track_event`) to an action: `enroll`, `unenroll`, `tag` or `untag`.

```json
{"project":"acme","event":"signup","action":"enroll","campaign_id":1}
{"project":"acme","event":"purchase","action":"unenroll","campaign_id":1}
{"project":"acme","event":"purchase","action":"tag","tag":"customer"}
```
`list_triggers`, `set_trigger_enabled`, `delete_trigger` manage them. `track_event` returns which triggers ran.
</details>

<details>
<summary><b>Files and attachments</b></summary>

`upload_file` takes base64 (max 10 MB) and returns a public URL. Attach a file to an email, or add a download link under the body:

```json
// upload_file
{"project":"acme","filename":"guide.pdf","content_type":"application/pdf","content_base64":"<base64>"}
// create_email: "attachments":[{"file_id":1,"as":"attachment"}]   or  "as":"link"
```
PDFs and plain images open in the browser; every other type downloads. `list_files` and `delete_file` manage them.
</details>

<details>
<summary><b>Tests and previews</b></summary>

- `preview_email`: render an email for a contact or sample vars; reports missing vars.
- `preview_campaign`: dry run of a sequence for a sample contact; nothing is sent.
- `send_test`: `{"email_id":1,"to":"me@example.com"}` sends one copy with a `[TEST]` subject prefix, rendered with `contact_email` or `vars`. Keys without send rights may only send to the company's `test_recipients`.
- In **log mode** every test and send is recorded but nothing leaves the server.
</details>

<details>
<summary><b>Stats and the send log</b></summary>

```json
// stats: contacts by status, sends, opens, clicks, bounces, events over the last N days, plus send_limits
{"project":"acme","days":7}
// list_messages: queued, held, sent, delivered, opened, clicked, bounced, complained, failed, cancelled
{"project":"acme","status":"failed"}
// list_messages: everyone who opened ("opened" includes those who clicked) or clicked
{"project":"acme","engaged":"opened"}
```
`get_message` shows the rendered email, `retry_message` queues a failed one again (needs send rights). `get_campaign` and `list_campaigns` include per-campaign counts.
On Resend, opens and clicks also need open and click tracking turned on for the sending domain in Resend. Over SMTP they come from Raven's own tracking; see [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them).
</details>

<details>
<summary><b>Unsubscribes, bounces and complaints</b></summary>

Every email gets an unsubscribe link (`<base url>/u/<token>`, a confirm button, then a confirmation page) and `List-Unsubscribe` headers.
Unsubscribing stops every campaign for that contact and cancels their queued mail. A permanent bounce or a complaint reported by Resend (or, over SMTP, a refusal or bounce mail Raven reads over IMAP) sets the contact's status to `bounced` or `complained` and stops all mail to them. A temporary bounce (such as a full mailbox) marks only that one email as bounced; the contact stays subscribed.
To unsubscribe someone yourself: `set_contact_status` with `"status":"unsubscribed"`.
Unsubscribe links are signed with `RAVEN_SECRET` and use your public URL (`RAVEN_DOMAIN` or `RAVEN_BASE_URL`), so get both right before the first real send. Cold emails carry the same link, and opt-outs last: see [Cold email](#cold-email).
</details>

### Connect an SMTP mailbox

A mailbox lets a company send from its own email account instead of Resend. **A person does this in the dashboard**: the company page,
**Email connection**. Mailbox settings, and above all the password, are never taken through the API or MCP (`connect_mailbox`, `test_mailbox`,
`remove_mailbox` and `set_default_connection` are refused for API keys and hidden from MCP). If you are an agent, tell the person to do this step and never ask for the password.

**Google (Gmail or Google Workspace).** Choose provider **Google**: Raven fills in `smtp.gmail.com` port 465 and `imap.gmail.com` port 993, and the username is the address.
The password must be a 16-character **app password**, not the account password. Create one in your Google account (Security, App passwords); it needs 2-Step Verification
turned on, and a Workspace admin can switch app passwords off.

**Other providers.** Choose **Other** and enter what your provider's help pages list:

| Field | Meaning |
| --- | --- |
| SMTP host and port | Port **465** uses implicit TLS. Any other port (usually **587**) must offer STARTTLS: Raven refuses to log in without encryption, and the certificate must be valid |
| IMAP host and port | Port **993** uses implicit TLS; any other port uses STARTTLS. Optional for normal email, **required for cold email** |
| Username | Often the full address; the default is the email address |
| Password | The mailbox password or an app password. Saved encrypted, never shown again; changing the host or username needs it typed again |

**Microsoft 365 and Outlook are not supported yet.** Their IMAP needs OAuth sign-in, and Raven only does password login.

Saving checks the SMTP login and, if IMAP is set, the IMAP login, and **saves nothing if either fails**. **Test** does the same and sends one real test email from the
mailbox to itself (also in log mode), then reports SPF, DKIM and DMARC, and for cold mailboxes whether the same domain also sends the company's normal email (it should not).
If the test cannot connect, your hosting company may block outgoing SMTP ports. Many do: try the other of 465 and 587, or ask the host to open it.

**IMAP is optional for normal email and required for cold.** Without IMAP, Raven can still send, but it cannot see replies or bounce mails, and sent emails are never
marked delivered. Raven reads each mailbox every two minutes, and only in live mode.

The first mailbox of a company with no Resend key becomes its default connection. You can change that, remove a mailbox (refused while a campaign still sends from it),
and `list_mailboxes` shows each mailbox's status without the password. If a login stops working, the mailbox shows an error and its mail waits until it is fixed or tested again.
Nothing is ever sent through Resend in its place.

### Stats over SMTP and how far to trust them

Resend reports delivery events by webhook. An SMTP server does not, so over SMTP Raven works things out itself. Treat the numbers as rough.

| Stat | What it means over SMTP |
| --- | --- |
| Sent | The mail server accepted the email. It says nothing about the inbox |
| Delivered | Needs IMAP. One day after sending, with no bounce seen and the mailbox read since, the email counts as delivered. A bounce that arrives later still turns it into bounced. Without IMAP it stays "sent" |
| Opened | A tiny image in the email was loaded from your Raven. Mail apps and security scanners can load images without a person reading, and people who block images are never counted, so this can be too high or too low. Treat it as a trend |
| Clicked | A person (or a link checker) followed a link that goes through your Raven first. A click also counts as an open and as delivered. Raven ignores HEAD requests |
| Bounced | The server refused the address while sending, or a bounce mail was read over IMAP. A permanent one stops mail to that contact; a temporary one marks only that email |
| Complained | Not reported over SMTP |

**`RAVEN_BASE_URL` must be a public address** (or `RAVEN_DOMAIN`, which sets it) for opens and clicks to work: the tracking image and the click links point at it, and a
`localhost` address only works on your own machine. Open and click links are added when the email is sent, not stored, so previews and the send log never count as opens, and
unsubscribe links are never rewritten. Each campaign has switches for opens and clicks (on for new campaigns). They only apply to mail sent by SMTP: on Resend, tracking is set in Resend.

### UTM tags

Raven can add `utm_source`, `utm_medium`, `utm_campaign` and `utm_content` to the links in your emails, so your analytics can tell which email brought a visit. It works the same on Resend and SMTP.
It is **on for campaigns created after the upgrade** and **off for campaigns that existed before it**, so nothing about their links changes until you turn it on. Set it per campaign in the dashboard
(campaign page, **Tracking**) or with `tracking` in `create_campaign` and `update_campaign`:

```json
{"tracking":{"opens":true,"clicks":true,
  "utm":{"on":true,"source":"raven","medium":"email","campaign":null,"content":"onboarding-{n}"}}}
```

| Tag | Default | Override |
| --- | --- | --- |
| `utm_source` | `raven` | `source` |
| `utm_medium` | `email` | `medium` |
| `utm_campaign` | The campaign name as a lowercase slug, fixed when the campaign first starts (renaming it later changes nothing) | `campaign`; `null` or empty goes back to automatic |
| `utm_content` | `email-<step>`, using the step number from 1, and `-v<n>` added when a variant went out | `content`; `{n}` becomes the step number. A variant still adds `-v<n>`. `null` or empty goes back to automatic |

Values are trimmed and cut to 100 characters; source and medium cannot be empty. `preview_campaign` and `get_campaign` (`utm_example`) show the tags.

Tags are **skipped** on a link that already has any `utm_` parameter, on links that look signed (for example `X-Amz-Signature` or `signature`), on Raven's own links (unsubscribe, file links), and on anything that is not `http` or `https` (such as `mailto:`).
They are added to link `href`s in HTML and to plain-text URLs. The `[TEST]` copies from `send_test` are not tagged.

### Subscribers and prospects

Every contact is one of two kinds.

- A **subscriber** gave the company their email (signed up, opted in). Normal sequences, broadcasts and triggers reach subscribers only. This is the default, and every contact made by `track_event`, `save_contact`, `enroll` or the dashboard is a subscriber.
- A **prospect** did not sign up. Prospects are added only with `import_prospects` (or the dashboard's **Import prospects**), which records where the list came from. They never receive newsletters, welcome emails or any normal campaign, and they get only [cold sequences](#cold-email).

A prospect who later signs up (a `track_event` for them, or `save_contact` with `"kind":"subscriber"`) becomes a subscriber, and their cold sequences stop. A subscriber can never be turned into a prospect, and an import never changes an existing subscriber.
Filter with `list_contacts` and `"kind":"prospect"`.

### Cold email

Cold email means writing to people who did not ask for it. Raven supports it in a deliberately slow, limited way, and **it is your responsibility**: you must follow the law in each recipient's country
(consent and opt-out rules differ a lot), and you decide who gets mail. **Resend forbids cold email, so Raven never sends it through Resend**; a cold sequence only sends through an SMTP mailbox set up for it.

**1. A cold mailbox.** In the dashboard, connect a mailbox ([steps above](#connect-an-smtp-mailbox)) with **IMAP set**, tick cold email and confirm you are responsible for who you email. A cold mailbox cannot use a different reply-to address
(replies must land where Raven reads them). Use a separate domain, not the one that sends your normal email: cold email can hurt a domain's reputation, and the mailbox test warns if the domain is shared.

**2. A footer.** The company needs a footer with a postal address (`save_project`, `footer`). Cold emails are plain, unstyled messages with that footer and an unsubscribe link in small print at the bottom.

**3. Prospects.** Import them, in the dashboard or with `import_prospects` (up to 5000 rows per call):

```json
{"project":"acme","source":"directory export 2026-12","dry_run":true,
 "rows":[{"email":"sam@example.com","name":"Sam","country":"DE","vars":{"timezone":"Europe/Berlin"},"tags":["cafes"]}]}
```

`source` is required. `dry_run` only counts. The result says how many are ready or imported, and how many are already subscribers, already prospects (details are merged in), blocked or invalid.
People who opted out, bounced or complained are **blocked**: never imported again, never mailed.

**4. A cold sequence.** `create_campaign` with `"channel":"cold"` (a sequence only; the channel cannot be changed later), sent from the cold mailbox. Enroll prospects with `enroll`; triggers cannot enroll anyone in a cold sequence, and `enroll` never creates contacts.
By default it sends only on weekdays from 09:00 to 16:30 in the prospect's own time zone (`vars.timezone`, UTC if they have none). Later emails go out as replies in the same thread, under the first email's subject.
Raven refuses to activate it until the mailbox works and has IMAP, the sequence has an email, and the company has a footer; `get_campaign` lists what is missing under `cold_problems`. Activating is a decision for the person, not an agent.

**5. A slow start.** Each cold mailbox may send at most **5 cold emails in any 24 hours on its first day, 2 more for every earlier day it sent cold email, and never more than 30**.
The first-day number (5) is a setting: change it in the dashboard under **Settings**, **Cold email** (`save_settings` with `cold_start`, dashboard only). The ramp of 2 a day stays; the ceiling is 30, or the first-day number if that is higher. Sends are spaced a few minutes apart (4 to 11) and one at a time.
`list_mailboxes` shows `cold_limit` (sent in 24 h, and the cap). `RAVEN_DAILY_CAP` does **not** count cold email, but a company's own **Daily limit** does.

**6. Stop on reply.** Raven reads the mailbox over IMAP. When a prospect replies, their cold sequences stop and any cold email still waiting is cancelled. An automatic out-of-office note is not a reply: the next email waits five more days.
A reply whose first line is `unsubscribe`, `stop` or `remove me` (with or without please) also unsubscribes the person. See [Replies](#replies).

**7. Opt-outs last.** Every cold email has an unsubscribe link. An unsubscribe, bounce or complaint is never undone by an import. Even if you delete such a contact, Raven keeps a one-way hash of the address so a later import cannot mail them again.

**8. Automatic pause.** If a mailbox's cold email bounces too much (3 or more bounces and over 3% of its last 100 cold emails), Raven pauses that mailbox's running cold sequences and writes why on the mailbox. Check your list before you activate them again.

Tracking and UTM tags apply to cold sequences like any other campaign. Open and click tracking is on for new ones, but it can make cold email more likely to land in spam, so consider switching it off for cold sequences.

### A different email for each company

A cold campaign does not have to send everyone the same text. The campaign's emails can be an empty frame, and an agent writes the whole email for each person into that person's `vars`.
There is no spreadsheet to keep: the agent does it all with operations.

```json
// 1. create_email, once per step. "text" keeps paragraphs and links exactly as written
{"project":"acme","name":"Cold 1","format":"text","subject":"{{subject_1}}","body":"{{email_1}}"}
{"project":"acme","name":"Cold 2","format":"text","subject":"{{subject_1}}","body":"{{email_2}}"}
// 2. create_campaign: a draft; the second email goes out 4 days later, in the same thread
{"project":"acme","name":"Kitchen studios","kind":"sequence","channel":"cold","sender":"mailbox-1",
 "steps":[{"email_id":1},{"email_id":2,"delay_minutes":5760}]}
// 3. import_prospects: each person gets their own emails
{"project":"acme","source":"company websites 2026-12","rows":[
 {"email":"dana@studio-one.example.com","name":"Dana","vars":{"timezone":"America/New_York",
  "subject_1":"The walnut island on your homepage",
  "email_1":"Hi Dana,\n\nI liked the walnut island you show first. Do you quote custom work like that by hand?",
  "email_2":"Hi Dana, did you get a chance to look at this?"}},
 {"email":"lee@studio-two.example.com","name":"Lee","vars":{"timezone":"America/Chicago",
  "subject_1":"Your second showroom",
  "email_1":"Hi Lee,\n\nCongratulations on the new showroom. How do the two teams share customer notes?",
  "email_2":"Hi Lee, is this something you are looking at this year?"}}]}
// 4. preview_email: read what one person will get
{"email_id":1,"contact_email":"dana@studio-one.example.com"}
// 5. enroll, after the texts are saved and a person has read them
{"campaign_id":1,"emails":["dana@studio-one.example.com","lee@studio-two.example.com"]}
```

- **Nothing goes out half empty.** If a person has no `email_1`, their email is `held`. Save the text (`save_contact`) and it goes out.
- **Change a text later** with `save_contact` or by importing the person again: `vars` are merged, and emails not yet prepared use the new text.
- **Carry on a thread that began elsewhere.** If you already wrote to someone outside Raven, put that email's Message-ID in their `vars` as `thread_message_id` (for example `"<abc.123@example.com>"`). The sequence's first email then goes out as a reply to it (`In-Reply-To` and `References` set, `Re:` added to the subject), and later emails follow as usual. A value that is not a Message-ID is ignored. Raven only spots replies to its own emails, so check the old thread for answers before you enroll anyone.
- **Raven adds** the footer and the unsubscribe link, so leave them out of the text. Pacing, time zones and stopping on reply work as in any cold sequence.
- **Enrolling is the moment of approval once a campaign is active.** Activating needs send rights, but any key for the company can `enroll` into a campaign that is already active, and those emails are then sent.
  An agent should show a person the texts first, and enroll after they agree.
- Use `"format":"text"` for this. In `markdown`, a link that contains `&` does not survive inside a variable, and `html` ignores line breaks.

### Replies

Replies, out-of-office notes and bounces to anything sent from a mailbox with IMAP are read every two minutes (live mode only). **Replies** in the dashboard lists them, with a count of new ones in the menu.
`list_replies` returns them (`status`: `new`, `interested`, `not_interested`, `blocked`, with `new_count`), and `mark_reply` sets one. Marking `blocked` also unsubscribes the person. A reply is matched to the email it answers,
so the contact and campaign are known, and a `raven.replied` event is recorded. Replies to a message are shown, not answered: reply from the mailbox's own inbox.

### Delivery stats (the Resend webhook)

For mail sent through Resend, delivered, opened, clicked, bounced and complained come only from a Resend webhook, and each event is applied once. (Mail sent by SMTP does not use it; see [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them).)

- **A company with its own connected key:** Raven creates the webhook for you (full-access key, `https` base URL) and stores its secret. Its address is `<base url>/webhooks/resend/<company slug>`.
- **Companies using the server's `RESEND_API_KEY`:** in Resend, add a webhook for `<base url>/webhooks/resend` with the events above, put its signing secret in `.env` as `RESEND_WEBHOOK_SECRET`, and recreate the container.

Without a secret Raven answers webhooks with 503 and warns at startup. Events for emails Raven did not send are ignored.

## API reference

Authentication: `Authorization: Bearer rvn_...`. `GET /api` (no auth) returns every operation with its JSON schema; `GET /health` is the health check.
Responses are `{"ok":true,"result":...}` or `{"ok":false,"error":"..."}`. List the same operations in a shell with `node src/cli.ts ops`.

<details>
<summary><b>All operations</b> (53)</summary>

Operations marked "send" need a key with send rights; "all" needs an all-companies key; read-only operations never change data.
Operations marked "dashboard" can only be run by a person (the dashboard, or the CLI in the server's own shell): API keys get a 403 and MCP does not list them.
They are the ones that handle mailbox passwords.

| Group | Operation | What it does |
| --- | --- | --- |
| Companies | `list_projects` | Companies this key can use, with sender settings |
| | `save_project` (all) | Create or update a company: senders, footer, test recipients, daily cap |
| | `delete_project` (all, send) | Delete a company and everything in it |
| Email connection | `email_status` | Default connection (Resend or SMTP), mailboxes, Resend key source, domain status and DNS records, webhook, `next_steps` |
| | `connect_email` (all, send) | Save the company's Resend key (encrypted); set up the webhook |
| | `disconnect_email` (all, send) | Remove the company's own key and webhook |
| | `add_domain` (all, send) | Register a sender domain in Resend; returns DNS records |
| | `verify_domain` (all, send) | Ask Resend to check the DNS records now |
| Mailboxes (SMTP) | `list_mailboxes` | A company's mailboxes with status, cold settings and cold limit; never the password |
| | `connect_mailbox` (dashboard) | Connect or edit a mailbox; the login is checked first and nothing is saved if it fails |
| | `test_mailbox` (dashboard) | Check SMTP and IMAP login, SPF, DKIM, DMARC; sends one test email to itself |
| | `remove_mailbox` (dashboard) | Remove a mailbox (refused while a campaign sends from it) |
| | `set_default_connection` (dashboard) | Choose what the company's default sender uses: a mailbox, or Resend |
| Events and contacts | `track_event` | Record an event, upsert the contact, run triggers. A prospect who appears here becomes a subscriber |
| | `save_contact` | Create or update a contact (vars, tags); `kind: "subscriber"` turns a prospect into a subscriber |
| | `get_contact` | A contact with campaigns, events and messages |
| | `list_contacts` | Search by tag, status, kind (subscriber or prospect) or text |
| | `import_prospects` | Import people who did not sign up, for cold sequences; `source` required, `dry_run` to count |
| | `set_contact_status` | Subscribe or unsubscribe |
| | `delete_contact` | Delete a contact and their history |
| Emails | `create_email`, `update_email`, `get_email`, `list_emails`, `delete_email` | Manage emails |
| | `preview_email` | Render for a contact or sample vars |
| | `send_test` | Send one `[TEST]` copy |
| Files | `upload_file`, `list_files`, `delete_file` | Files up to 10 MB, public URLs |
| Campaigns | `create_campaign`, `update_campaign`, `get_campaign`, `list_campaigns` | Sequences and broadcasts, always created as drafts. `channel: "cold"` makes a cold sequence; `tracking` sets opens, clicks and UTM |
| | `preview_campaign` | Dry run for a sample contact |
| | `activate_campaign` (send) | Approve and start; also resumes a paused campaign |
| | `pause_campaign` | Pause or unschedule (any key) |
| | `archive_campaign` | Stop for good, end enrollments, disable its triggers |
| | `enroll`, `unenroll` | Add or remove contacts from a sequence (a cold sequence takes imported prospects only) |
| Triggers | `create_trigger`, `list_triggers`, `set_trigger_enabled`, `delete_trigger` | `event -> enroll / unenroll / tag / untag` |
| Messages and stats | `list_messages`, `get_message` | The send log, with when each email was opened and clicked. `engaged: "opened"` or `"clicked"` finds everyone who did |
| | `retry_message` (send) | Queue a failed message again |
| | `stats` | Overview and `send_limits` |
| Replies | `list_replies` | Replies and out-of-office notes read from the mailboxes, with `new_count` |
| | `mark_reply` | Mark a reply new, interested, not interested or blocked (blocked also unsubscribes) |
| Settings | `get_settings` | Server-wide settings: `cold_start`, the first-day cold limit per mailbox |
| | `save_settings` (dashboard) | Change them |
| API keys | `create_api_key` (all, send) | Create a key; shown once |
| | `list_api_keys` (all) | List keys (never the secrets) |
| | `revoke_api_key` (all, send) | Revoke a key |

Operations that take a `project` check it against the key: a company key can only use its own company.
</details>

## Environment variables

Set them in `.env` (Docker Compose reads it) or in the process environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `RAVEN_DOMAIN` | unset | Your domain for the bundled HTTPS (`--profile https`). Caddy gets its certificate, and the public URL becomes `https://<domain>` |
| `RAVEN_BASE_URL` | `https://<RAVEN_DOMAIN>`, else `http://localhost:<PORT>` | Public URL, no trailing slash. Set it only behind your own reverse proxy; it wins over `RAVEN_DOMAIN`. Used in unsubscribe, file, open and click links and the webhook address, so it **must be public** for opens and clicks over SMTP to work. An `https` value marks the login cookie Secure |
| `RAVEN_ADMIN_PASSWORD` | empty | Dashboard password. Empty disables dashboard login |
| `RAVEN_SECRET` | generated into `<data>/secret` | Signs cookies, unsubscribe and tracking links, encrypts saved Resend keys and mailbox passwords. Never change it once live |
| `RAVEN_SEND_MODE` | `log` | `log` records without sending and never reads a mailbox; `live` sends for real through Resend and SMTP and reads mailboxes over IMAP. `resend` is still accepted and means `live` |
| `RESEND_API_KEY` | empty | Resend key for companies without their own |
| `RESEND_WEBHOOK_SECRET` | empty | Signing secret for `/webhooks/resend` (server key only) |
| `RAVEN_DAILY_CAP` | `80` | Max emails in any rolling 24 h across all companies; `0` = no limit. Cold email is **not** counted: it has its own ramping limit per mailbox |
| `PORT` | `8787` | Port the process listens on |
| `RAVEN_DATA_DIR` | `./data` (`/data` in Docker) | Database, uploaded files and the generated secret |
| `RAVEN_DB_PATH` | `<data>/raven.db` | Database file |
| `RAVEN_WORKER_INTERVAL_MS` | `15000` | How often the worker checks for due emails |
| `RAVEN_SEND_GAP_MS` | `600` | Pause between two sends in a batch, to stay under Resend's rate limit |

## Connect your app

Give each app a key for its own company **without** send rights. It can report events; what those events do is configured in Raven.

<details open>
<summary><b>curl</b></summary>

```bash
curl -X POST https://raven.example.com/api/track_event \
  -H "Authorization: Bearer $RAVEN_KEY" -H "Content-Type: application/json" \
  -d '{"project":"acme","email":"dana@example.com","name":"Dana","event":"signup",
       "vars":{"plan":"pro","guide_url":"https://example.com/guide"},"tags":["trial"]}'
```
</details>

<details>
<summary><b>Node</b> (18+, built-in <code>fetch</code>)</summary>

```js
const res = await fetch(`${process.env.RAVEN_URL}/api/track_event`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${process.env.RAVEN_KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ project: 'acme', email: 'dana@example.com', event: 'signup', vars: { plan: 'pro' } }),
});
const data = await res.json();
if (!data.ok) throw new Error(data.error);
```
</details>

<details>
<summary><b>Python</b> (standard library)</summary>

```python
import json, os, urllib.request

req = urllib.request.Request(
    os.environ["RAVEN_URL"] + "/api/track_event",
    data=json.dumps({"project": "acme", "email": "dana@example.com", "event": "signup", "vars": {"plan": "pro"}}).encode(),
    headers={"Authorization": "Bearer " + os.environ["RAVEN_KEY"], "Content-Type": "application/json"},
)
print(json.load(urllib.request.urlopen(req)))
```
</details>

Make the call from your backend, not a browser, so the key stays secret. If Raven is down, `track_event` fails: retry it, or queue events in your app.

## Docker operations

| Task | Command |
| --- | --- |
| Start | `docker compose up -d --build` |
| Start with HTTPS | `docker compose --profile https up -d --build` |
| Update | `git pull && docker compose up -d --build` (the database upgrades itself at startup; [back up](#docker-operations) first) |
| Logs | `docker compose logs -f raven` |
| Stop | `docker compose down` (the data volume stays) |
| CLI in the container | `docker compose exec raven node src/cli.ts ops` |
| Run an operation | `docker compose exec raven node src/cli.ts stats '{"project":"acme"}'` |

Data (SQLite, uploaded files and the generated secret) lives in the `raven-data` volume.

<details>
<summary><b>Backup and restore</b></summary>

Stop Raven so the database file is consistent, then stream the volume out through a one-off container:

```bash
docker compose stop raven
docker compose run --rm --no-deps -T --entrypoint tar raven czf - -C /data . > raven-backup.tgz
docker compose start raven
```

Restore into the volume (this replaces what is there):

```bash
docker compose stop raven
docker compose run --rm --no-deps -T --entrypoint sh raven -c 'rm -rf /data/* && tar xzf - -C /data' < raven-backup.tgz
docker compose start raven
```

The backup contains the generated `secret` file, encrypted Resend keys and encrypted mailbox passwords; store it privately. If you set `RAVEN_SECRET` in `.env`, back that up too.
</details>

<details>
<summary><b>HTTPS</b></summary>

`docker compose --profile https up -d` adds a Caddy container running `caddy reverse-proxy --from $RAVEN_DOMAIN --to raven:8787`, publishing ports 80 and 443 and keeping certificates in the `caddy-data` volume.
Requirements: `RAVEN_DOMAIN` set, its DNS pointing at the host, and ports 80/443 reachable. `RAVEN_BASE_URL` then defaults to `https://$RAVEN_DOMAIN`; remove it from `.env` if it still says `localhost`. Raven itself stays bound to `127.0.0.1:8787`.
Already have a reverse proxy? Point it at `127.0.0.1:8787`, set `RAVEN_BASE_URL` to your public address and skip the profile.
</details>

Without Docker: Node 24+, `npm ci --omit=dev`, then `node src/server.ts` with the variables above in the environment.

**Upgrading from a version without SMTP.** Pull and rebuild as above. The database adds its new tables and columns by itself at startup, so there is nothing to run by hand,
but a copy of the data first is cheap insurance. Existing companies keep sending through Resend. Campaigns created before the upgrade keep their links as they were (UTM tags off); new campaigns have UTM tags on.
If you used `RAVEN_SEND_MODE=resend`, it keeps working.

## Development

```bash
npm ci
npm run dev          # log mode with file watching; set RAVEN_ADMIN_PASSWORD
npm test             # node --test, no network
npm run typecheck
node src/cli.ts ops  # list operations
```

TypeScript runs directly on Node 24 (no build step). Tests replace the transport, so nothing reaches Resend or a mail server. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## Architecture

| Part | Where |
| --- | --- |
| Every operation, defined once (REST, MCP, CLI and dashboard share them) | `src/ops.ts` |
| Business logic and the send worker | `src/core.ts` |
| Sequence conditions, windows, gaps | `src/rules.ts` |
| Company email connection, Resend domains and webhooks | `src/connect.ts`, `src/resend.ts` |
| Sending (`Transport`: Resend or SMTP) | `src/transport.ts` |
| SMTP and IMAP protocol code: sending, reading inbound mail, mailbox checks | `src/mailbox.ts` |
| Mailboxes, prospects, replies and mailbox polling (database side) | `src/mailboxes.ts` |
| Open and click tracking, UTM tags | `src/tracking.ts` |
| Sealing secrets (Resend keys, mailbox passwords) | `src/crypto.ts` |
| HTTP server, webhooks, unsubscribe pages | `src/server.ts` |
| MCP server | `src/mcp.ts` |
| SQLite via `node:sqlite` | `src/db.ts` |
| Dashboard (plain JavaScript) | `public/` |

Stack: Node 24, built-in SQLite, [Hono](https://hono.dev), the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), zod, marked, nodemailer (SMTP), ImapFlow and mailparser (IMAP).
One process runs the HTTP server, the worker loop (every 15 s and right after any change) and, in live mode, the mailbox reader (every two minutes).

## Security notes

- The dashboard has **one shared admin password**. Anyone who knows it controls everything. Use a long one and HTTPS.
- Login uses an HttpOnly, SameSite=Strict cookie, and dashboard writes also need a custom header that a cross-site form cannot send.
- Raven API keys are stored as hashes; Resend keys and mailbox passwords are encrypted with `RAVEN_SECRET`; none of them is ever returned by the API.
- Mailbox passwords are entered only in the dashboard. API keys and agents cannot connect, test or remove a mailbox, and MCP does not list those operations. Error messages from mail servers have the password removed before they are stored.
- Open and click links are signed with `RAVEN_SECRET`, so they cannot be forged or turned into an open redirect to a link Raven did not put in an email.
- Webhooks are verified by signature (Svix scheme) and applied once per delivery id.
- Uploaded files other than PDFs and plain images are served as downloads, so an uploaded HTML or SVG file cannot run on the dashboard's origin.
- Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## Limits

Be realistic about what this is.

- **Single process, SQLite.** No clustering or high availability. Fine for modest volumes; not built for millions of contacts.
- **Resend or a password-login SMTP mailbox.** Microsoft 365 is not supported yet (its IMAP needs OAuth), and other providers' APIs are not supported. See [Email providers](#email-providers).
- **SMTP stats are rough.** There is no complaint data, "delivered" is a guess after a day, and opens can be wrong either way. See [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them).
- **Cold email is small on purpose.** It goes through your own mailbox only, ramps up slowly (never above 30 a day per mailbox) and is not a bulk sender. The law and your list are your responsibility; see [Cold email](#cold-email).
- **One shared admin password**, no per-user accounts or roles in the dashboard.
- **No visual template library or drag-and-drop automation builder.** Emails are text, Markdown or HTML (with an editor in the dashboard); logic is the rules above.
- **Backups are your job**; see [Backup and restore](#docker-operations).

## FAQ and troubleshooting

<details>
<summary><b>Do I need Resend?</b></summary>

No. A company can send through an SMTP mailbox instead (see [Connect an SMTP mailbox](#connect-an-smtp-mailbox)), and a company with no Resend key at all uses its first mailbox. Resend remains supported and is still the default for companies that have a key.
Microsoft 365 is not supported yet, and providers with their own API (Amazon SES, Postmark, Mailgun, SendGrid) are not supported, though contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md#other-email-providers).
</details>

<details>
<summary><b>Can I send cold email?</b></summary>

Yes, through an SMTP mailbox set up for it, never through Resend (Resend forbids cold email). It is slow and capped, and you are responsible for following the law in each recipient's country. See [Cold email](#cold-email).
</details>

<details>
<summary><b>Can I use Resend and a mailbox together?</b></summary>

Yes. One company can send its normal email through Resend and its cold email through a mailbox. Each campaign picks its sender, and an email never switches from one to the other.
Use a separate domain for the cold mailbox: mail providers judge a domain by everything it sends, whichever way it is sent, so spam reports on cold email can also push your receipts and welcome emails into spam.
</details>

<details>
<summary><b>I cannot log in on localhost</b></summary>

Your public URL (`RAVEN_BASE_URL`, or `RAVEN_DOMAIN`) uses `https`, so the login cookie is marked Secure and the browser drops it over plain `http`. Locally, unset `RAVEN_DOMAIN` and use `RAVEN_BASE_URL=http://localhost:8787`, and recreate the container. Also check that `RAVEN_ADMIN_PASSWORD` is set.
</details>

<details>
<summary><b>Emails are not really sent</b></summary>

`RAVEN_SEND_MODE` is `log` (the default). Set `live` (`resend` also works), make sure the company has a Resend key (its own or `RESEND_API_KEY`) or a working mailbox, and run `docker compose up -d`. Check `email_status` and its `next_steps`.
</details>

<details>
<summary><b>Domain stays "pending" or "not_added"</b></summary>

Add the company's sender domain (`add_domain`), add every DNS record exactly as shown, then run `verify_domain` or **Check DNS now**. DNS changes can take a while. Some DNS providers append the domain automatically; do not add it twice.
</details>

<details>
<summary><b>An email is "held"</b></summary>

It uses a variable the contact does not have, and no fallback. Set the variable with `save_contact` and it goes out; or add a fallback `{{var | default}}` to the email. Find them with `list_messages` and `status: "held"`.
</details>

<details>
<summary><b>An email is queued but not sent</b></summary>

Check the campaign is activated; the send window (waits until it opens); `min_gap_minutes`; and the daily cap (`stats` shows `send_limits`). Mail over the cap goes out oldest first when room frees up. A mailbox with a login error holds its mail until it is fixed (see the company page). Cold email also waits for the mailbox's slow ramp-up limit and its gaps.
</details>

<details>
<summary><b>No opens, clicks or bounces appear</b></summary>

For Resend, the webhook is missing: see [Delivery stats](#delivery-stats-the-resend-webhook). Raven needs a public `https` address for Resend to reach it. Opens and clicks also need tracking enabled on the domain in Resend. Check `docker compose logs raven` for `webhook` lines.

For an SMTP mailbox, `RAVEN_BASE_URL` (or `RAVEN_DOMAIN`) must be a public address, the campaign's opens and clicks switches must be on, and "delivered" and bounces need IMAP. See [Stats over SMTP](#stats-over-smtp-and-how-far-to-trust-them).
</details>

<details>
<summary><b>"the saved Resend key cannot be read" or "the saved password cannot be read"</b></summary>

`RAVEN_SECRET` changed (or the data's `secret` file was lost). Connect the company's email again, and enter each mailbox's password again in the dashboard.
</details>

<details>
<summary><b>A mailbox will not connect, or shows an error</b></summary>

The message is the mail server's, with the password removed. For Google, use a 16-character app password, not the account password. Check the host, the port (465 or 587 for SMTP, usually 993 for IMAP) and the username. If it cannot connect at all, your hosting company may block outgoing SMTP: try the other port, or ask them. Microsoft 365 is not supported yet. After fixing it, **Test** the mailbox in the dashboard; a passing test of the saved settings brings a mailbox back, and a mailbox with an error holds its mail meanwhile.
</details>

<details>
<summary><b>An SMTP email never becomes "delivered"</b></summary>

Over SMTP, "delivered" needs IMAP on the mailbox and a day without a bounce. Without IMAP, emails stay "sent". Check that the mailbox has IMAP and that Raven is in live mode.
</details>

<details>
<summary><b>Agent gets 401 or 403</b></summary>

401 means the key is wrong or revoked. 403 means the key lacks the right: activating campaigns needs `can_send`; creating companies, connecting email and managing keys need an all-companies key (with send rights for the sensitive ones). Connecting, testing and removing a mailbox are refused for every key: only a person in the dashboard can. Make a new key with the rights the task needs.
</details>

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first; coding agents should read [AGENTS.md](AGENTS.md).
Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) &copy; 2026 Raven contributors.
