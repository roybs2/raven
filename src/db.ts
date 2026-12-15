import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  from_email TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  reply_to TEXT NOT NULL DEFAULT '',
  footer TEXT NOT NULL DEFAULT '',
  test_recipients TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  vars TEXT NOT NULL DEFAULT '{}',
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'subscribed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, email)
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  subject TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'text',
  body TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  audience TEXT NOT NULL DEFAULT '{}',
  scheduled_at TEXT,
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  email_id INTEGER NOT NULL REFERENCES emails(id),
  delay_minutes INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS enrollments (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(campaign_id, contact_id)
);
CREATE INDEX IF NOT EXISTS enrollments_due ON enrollments(status, next_run_at);
CREATE TABLE IF NOT EXISTS triggers (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  event TEXT NOT NULL,
  action TEXT NOT NULL,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE CASCADE,
  tag TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  enrollment_id INTEGER REFERENCES enrollments(id) ON DELETE SET NULL,
  email_id INTEGER REFERENCES emails(id) ON DELETE SET NULL,
  is_test INTEGER NOT NULL DEFAULT 0,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  provider_id TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  delivered_at TEXT,
  opened_at TEXT,
  clicked_at TEXT
);
CREATE INDEX IF NOT EXISTS messages_status ON messages(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS messages_provider ON messages(provider_id);
-- Resend webhook deliveries already applied, by svix-id (Resend redelivers with the same id).
CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mailboxes (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  email TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  reply_to TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'other',
  username TEXT NOT NULL,
  password TEXT NOT NULL, -- sealed (crypto.ts), never returned
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  imap_host TEXT,
  imap_port INTEGER,
  cold INTEGER NOT NULL DEFAULT 0,
  cold_accepted_by TEXT,
  cold_accepted_at TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  last_error TEXT,
  imap_uidvalidity TEXT,
  imap_last_uid INTEGER,
  last_checked_at TEXT,
  next_cold_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, email)
);
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'reply',
  from_email TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  rfc_message_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(mailbox_id, rfc_message_id)
);
-- People who opted out, bounced or complained and were then deleted. Only a hash is kept, so a later import cannot email them again.
CREATE TABLE IF NOT EXISTS suppressed (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  email_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, email_hash)
);
CREATE INDEX IF NOT EXISTS replies_project ON replies(project_id, status);
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  can_send INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
-- Server-wide settings changed in the dashboard (key -> JSON value).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  op TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
`;

export type Row = Record<string, any>;

let db: DatabaseSync | undefined;

export function openDb(path = config.dbPath): DatabaseSync {
  if (path !== ':memory:') mkdirSync(join(path, '..'), { recursive: true });
  db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Columns added after v1. Each is added once, if missing.
const ADDED: [table: string, column: string, def: string][] = [
  ['projects', 'senders', "TEXT NOT NULL DEFAULT '[]'"],
  ['campaigns', 'sender', 'TEXT'],
  ['messages', 'from_addr', 'TEXT'],
  ['messages', 'reply_to', 'TEXT'],
  // Sequence rules. steps.rules: JSON {skip_if, only_if, variants, add_tags, window, expire_minutes}.
  // campaigns.settings: JSON {window, min_gap_minutes, exit_if, max_age_days}.
  ['steps', 'rules', 'TEXT'],
  ['campaigns', 'settings', 'TEXT'],
  // When the current step first became due (a window or gap may push next_run_at later; expiry counts from this).
  ['enrollments', 'step_due_at', 'TEXT'],
  // Max sends in any rolling 24 hours for this project (null = only the global cap applies).
  ['projects', 'daily_cap', 'INTEGER'],
  // The company's own Resend account (encrypted, see crypto.ts seal). Null = the server's RESEND_API_KEY.
  ['projects', 'resend_key', 'TEXT'],
  ['projects', 'webhook_id', 'TEXT'],
  ['projects', 'webhook_secret', 'TEXT'],
  // SMTP mailboxes, prospects and cold sequences.
  ['projects', 'default_mailbox_id', 'INTEGER'],
  ['contacts', 'kind', "TEXT NOT NULL DEFAULT 'subscriber'"],
  ['contacts', 'source', "TEXT NOT NULL DEFAULT ''"],
  ['contacts', 'country', "TEXT NOT NULL DEFAULT ''"],
  ['campaigns', 'channel', "TEXT NOT NULL DEFAULT 'normal'"],
  ['campaigns', 'tracking', 'TEXT'], // JSON; NULL on rows made before tracking existed
  ['messages', 'mailbox_id', 'INTEGER'],
  ['messages', 'rfc_message_id', 'TEXT'],
  ['messages', 'in_reply_to', 'TEXT'],
  ['messages', 'tracking', 'TEXT'], // JSON {opens, clicks} the message was sent with
  ['messages', 'smtp_started_at', 'TEXT'], // set just before an SMTP send: a queued message with this set may already have gone out
  ['messages', 'replied_at', 'TEXT'],
  ['messages', 'channel', "TEXT NOT NULL DEFAULT 'normal'"],
];
function migrate(d: DatabaseSync) {
  for (const [table, column, def] of ADDED) {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
  // Indexes on added columns can only be made after the columns exist.
  d.exec('CREATE INDEX IF NOT EXISTS messages_rfc ON messages(rfc_message_id); CREATE INDEX IF NOT EXISTS messages_mailbox ON messages(mailbox_id, channel, sent_at);');
}

export function getDb(): DatabaseSync {
  if (!db) openDb();
  return db!;
}

type Param = string | number | bigint | null | Uint8Array;
function clean(params: unknown[]): Param[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : (p as Param)));
}

export const q = {
  all: (sql: string, ...params: unknown[]) => getDb().prepare(sql).all(...clean(params)) as Row[],
  get: (sql: string, ...params: unknown[]) => getDb().prepare(sql).get(...clean(params)) as Row | undefined,
  run: (sql: string, ...params: unknown[]) => {
    const r = getDb().prepare(sql).run(...clean(params));
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  },
};

export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export const now = () => new Date().toISOString();
export const later = (minutes: number, from = Date.now()) => new Date(from + minutes * 60_000).toISOString();
export const json = <T = any>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
