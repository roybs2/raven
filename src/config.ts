import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const dataDir = env.RAVEN_DATA_DIR || join(process.cwd(), 'data');

/** RAVEN_SECRET, or a random one kept in <data>/secret, so there is never a default anyone could guess. */
function loadSecret(): string {
  if (env.RAVEN_SECRET) return env.RAVEN_SECRET;
  const file = join(dataDir, 'secret');
  mkdirSync(dataDir, { recursive: true });
  try { writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); } catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  return readFileSync(file, 'utf8').trim();
}

/** Public base URL, no trailing slash: RAVEN_BASE_URL, else https on RAVEN_DOMAIN (the bundled Caddy), else localhost. */
export function baseUrlFrom(e: Record<string, string | undefined>): string {
  return (e.RAVEN_BASE_URL || (e.RAVEN_DOMAIN ? `https://${e.RAVEN_DOMAIN}` : `http://localhost:${e.PORT || 8787}`)).replace(/\/$/, '');
}

export const config = {
  port: Number(env.PORT || 8787),
  // Used in unsubscribe links, file links and webhook addresses.
  baseUrl: baseUrlFrom(env),
  dataDir,
  dbPath: env.RAVEN_DB_PATH || join(dataDir, 'raven.db'),
  filesDir: join(dataDir, 'files'),
  // "live" (or the older name "resend") sends for real. Anything else is log mode: messages are stored as sent without calling anyone (dev and tests).
  sendMode: (env.RAVEN_SEND_MODE || 'log') as 'resend' | 'live' | 'log',
  /** True only in live mode: the one switch for SMTP, IMAP and Resend. */
  get live(): boolean { return this.sendMode === 'resend' || this.sendMode === 'live'; },
  resendApiKey: env.RESEND_API_KEY || '',
  resendWebhookSecret: env.RESEND_WEBHOOK_SECRET || '',
  adminPassword: env.RAVEN_ADMIN_PASSWORD || '',
  // Signs session cookies and unsubscribe links, encrypts saved Resend keys. Must never change once live.
  secret: loadSecret(),
  workerIntervalMs: Number(env.RAVEN_WORKER_INTERVAL_MS || 15_000),
  // Resend allows a few requests per second per account; stay well under it.
  sendGapMs: Number(env.RAVEN_SEND_GAP_MS || 600),
  // Max emails sent in any rolling 24 hours across all projects (0 = no limit). Resend's free plan is 100/day.
  dailyCap: Number(env.RAVEN_DAILY_CAP ?? 80),
  maxAttachmentBytes: 10 * 1024 * 1024,
};
