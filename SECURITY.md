# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability
reporting: open the **Security** tab of https://github.com/roybs2/raven and choose
**Report a vulnerability**. Include what you found, how to reproduce it, and the version or commit.

You can expect an acknowledgement, then a fix or a clear answer. This is a volunteer project and
there is no guaranteed response time.

## Supported versions

Only the latest commit on `main` is supported.

## What to keep in mind when running Raven

- Anyone with the dashboard password has full control, including all companies, their Resend keys and their mailboxes (which can send email as you).
- Raven API keys (`rvn_...`) are shown once and stored only as hashes. Revoke a leaked one in Settings.
- Resend keys and mailbox passwords saved in the dashboard are encrypted with `RAVEN_SECRET` and never shown again. Mailbox passwords can only be entered in the dashboard, never through the API or MCP.
- Use an app password for a mailbox where your provider offers one, so it can be revoked without changing your account password.
- Open and click tracking links are signed with `RAVEN_SECRET`, and the public `RAVEN_BASE_URL` they point at is reachable without a login by design.
- Serve Raven over HTTPS if it is reachable from the internet (see the README for the Caddy option).
- Keep `.env` and the data directory out of version control and back them up privately.
