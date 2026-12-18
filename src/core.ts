import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { json, later, now, q, tx, type Row } from './db.ts';
import { randomToken, sha256, unseal, unsubscribeUrl } from './crypto.ts';
import { render, variablesIn, type Format } from './render.ts';
import { transport } from './transport.ts';
import type { MailboxConfig } from './mailbox.ts';
import { NEW_TRACKING, OLD_TRACKING, cleanTracking, slugForUtm, tagLinks, trackHtml, utmParams, type Tracking } from './tracking.ts';
import { cleanCond, cleanWindow, isOpen, matches, nextOpen, zoneFor, type Cond, type Window } from './rules.ts';

export class RavenError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface Actor {
  name: string;
  projectId: number | null; // null = every project
  canSend: boolean;
  /** A person at the dashboard or the local CLI. Only a person may run personOnly operations (mailbox passwords). */
  person?: boolean;
}

const fail = (msg: string, status = 400): never => { throw new RavenError(msg, status); };
export const audit = (actor: Actor, op: string, detail: unknown) =>
  q.run('INSERT INTO audit (actor, op, detail, created_at) VALUES (?, ?, ?, ?)', actor.name, op, JSON.stringify(detail), now());
const normEmail = (e: string) => e.trim().toLowerCase();
const normTag = (t: string) => t.trim().toLowerCase();

// ---------- projects ----------

export type Sender = { key: string; from_email: string; from_name?: string; reply_to?: string; mailbox_id?: number };

export const mailboxKey = (id: number) => `mailbox-${id}`;
const mailboxesOf = (projectId: number): Row[] => q.all('SELECT * FROM mailboxes WHERE project_id = ? ORDER BY id', projectId);
const mailboxAsSender = (key: string, m: Row): Sender => ({ key, from_email: m.email, from_name: m.from_name, reply_to: m.reply_to, mailbox_id: m.id });

/** The mailbox the project's "default" sender is, if its default connection is SMTP. */
export function defaultMailbox(p: Row): Row | null {
  return p.default_mailbox_id ? q.get('SELECT * FROM mailboxes WHERE id = ? AND project_id = ?', p.default_mailbox_id, p.id) ?? null : null;
}

/** Senders that go out through Resend: the project's own address (unless its default is a mailbox) and its extra senders. */
export function resendSendersOf(p: Row): Sender[] {
  const own: Sender[] = defaultMailbox(p) ? [] : [{ key: 'default', from_email: p.from_email, from_name: p.from_name, reply_to: p.reply_to }];
  return [...own, ...json<Sender[]>(p.senders, [])];
}

/** Every sender of a project. "default" is the default mailbox if there is one, else the project's own from/reply-to; then project.senders and each mailbox as mailbox-<id>. */
export function sendersOf(p: Row): Sender[] {
  const dm = defaultMailbox(p);
  return [
    dm ? mailboxAsSender('default', dm) : { key: 'default', from_email: p.from_email, from_name: p.from_name, reply_to: p.reply_to },
    ...json<Sender[]>(p.senders, []),
    ...mailboxesOf(p.id).map((m) => mailboxAsSender(mailboxKey(m.id), m)),
  ];
}

export function senderFor(p: Row, key?: string | null) {
  const s = sendersOf(p).find((x) => x.key === (key || 'default')) ?? fail(`project "${p.slug}" has no sender "${key}" (has: ${sendersOf(p).map((x) => x.key).join(', ')})`);
  return { key: s.key, from: s.from_name ? `${s.from_name} <${s.from_email}>` : s.from_email, email: s.from_email, reply_to: s.reply_to || null, mailbox_id: s.mailbox_id ?? null };
}

/** The mailbox a sender key sends through, or null when it is a Resend sender. */
export function mailboxForSender(p: Row, key?: string | null): Row | null {
  const id = senderFor(p, key).mailbox_id;
  return id ? q.get('SELECT * FROM mailboxes WHERE id = ?', id) ?? null : null;
}

/** What the SMTP transport needs. Null if the saved password cannot be read (RAVEN_SECRET changed). */
export function mailboxConfig(m: Row): MailboxConfig | null {
  const password = unseal(m.password);
  return password === null ? null : { email: m.email, username: m.username, password, smtpHost: m.smtp_host, smtpPort: m.smtp_port, imapHost: m.imap_host, imapPort: m.imap_port };
}

export function projectView(p: Row) {
  // Secrets never leave the server, not even encrypted.
  const { resend_key, webhook_id, webhook_secret, ...rest } = p;
  return { ...rest, own_resend_key: !!resend_key, test_recipients: json<string[]>(p.test_recipients, []), senders: json<Sender[]>(p.senders, []), all_senders: sendersOf(p).map((s) => { const f = senderFor(p, s.key); return { ...s, ...f, via: f.mailbox_id ? 'smtp' : 'resend', cold: !!(f.mailbox_id && q.get('SELECT cold FROM mailboxes WHERE id = ?', f.mailbox_id)?.cold) }; }) };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanSenders(list: Sender[]): string {
  const seen = new Set<string>();
  return JSON.stringify(list.map((s) => {
    const key = s.key.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(key)) fail(`sender key "${s.key}": lowercase letters, digits and dashes only`);
    if (key.startsWith('mailbox-')) fail(`sender key "${s.key}": "mailbox-..." is reserved for connected mailboxes`);
    if (key === 'default') fail('sender key "default" is the project\'s own from address; pick another key');
    if (seen.has(key)) fail(`sender key "${key}" appears twice`);
    seen.add(key);
    const from_email = normEmail(s.from_email);
    if (!EMAIL_RE.test(from_email)) fail(`sender "${key}": invalid from_email`);
    if (s.reply_to && !EMAIL_RE.test(normEmail(s.reply_to))) fail(`sender "${key}": invalid reply_to`);
    return { key, from_email, from_name: s.from_name ?? '', reply_to: s.reply_to ? normEmail(s.reply_to) : '' };
  }));
}

export function resolveProject(actor: Actor, slug: string): Row {
  const p = q.get('SELECT * FROM projects WHERE slug = ?', slug) ?? fail(`unknown project "${slug}"`, 404);
  if (actor.projectId !== null && actor.projectId !== p.id) fail(`this key cannot use project "${slug}"`, 403);
  return p;
}

export function checkProjectId(actor: Actor, projectId: number) {
  if (actor.projectId !== null && actor.projectId !== projectId) fail('not allowed for this key', 403);
}

function owned(actor: Actor, table: 'emails' | 'campaigns' | 'triggers' | 'files' | 'contacts', id: number): Row {
  const row = q.get(`SELECT * FROM ${table} WHERE id = ?`, id) ?? fail(`${table.slice(0, -1)} ${id} not found`, 404);
  checkProjectId(actor, row.project_id);
  return row;
}

export function listProjects(actor: Actor) {
  const rows = actor.projectId === null ? q.all('SELECT * FROM projects ORDER BY name') : q.all('SELECT * FROM projects WHERE id = ?', actor.projectId);
  return rows.map(projectView);
}

export function saveProject(actor: Actor, input: { slug: string; name?: string; from_email?: string; from_name?: string; reply_to?: string; footer?: string; test_recipients?: string[]; senders?: Sender[]; daily_cap?: number | null }) {
  if (actor.projectId !== null) fail('only an all-projects key can create or change projects', 403);
  const slug = input.slug.trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(slug)) fail('slug: lowercase letters, digits and dashes only');
  const existing = q.get('SELECT * FROM projects WHERE slug = ?', slug);
  for (const [k, v] of [['from_email', input.from_email], ['reply_to', input.reply_to]] as const) if (v && !EMAIL_RE.test(v.trim())) fail(`invalid ${k} "${v}"`);
  const tr = input.test_recipients ? JSON.stringify(input.test_recipients.map(normEmail)) : undefined;
  const senders = input.senders ? cleanSenders(input.senders) : undefined;
  if (existing && senders) {
    const keys = new Set(['default', ...json<Sender[]>(senders, []).map((x) => x.key), ...mailboxesOf(existing.id).map((m) => mailboxKey(m.id))]);
    const used = q.all('SELECT name, sender FROM campaigns WHERE project_id = ? AND sender IS NOT NULL', existing.id).filter((c) => !keys.has(c.sender));
    if (used.length) fail(`sender "${used[0].sender}" is used by campaign "${used[0].name}"; change that campaign first`);
  }
  if (existing) {
    q.run(
      `UPDATE projects SET name = COALESCE(?, name), from_email = COALESCE(?, from_email), from_name = COALESCE(?, from_name),
       reply_to = COALESCE(?, reply_to), footer = COALESCE(?, footer), test_recipients = COALESCE(?, test_recipients), senders = COALESCE(?, senders) WHERE id = ?`,
      input.name, input.from_email, input.from_name, input.reply_to, input.footer, tr, senders, existing.id,
    );
    if (input.daily_cap !== undefined) q.run('UPDATE projects SET daily_cap = ? WHERE id = ?', input.daily_cap, existing.id);
  } else {
    if (!input.name || !input.from_email) fail('a new project needs name and from_email');
    q.run(
      'INSERT INTO projects (slug, name, from_email, from_name, reply_to, footer, test_recipients, senders, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      slug, input.name, input.from_email, input.from_name ?? input.name, input.reply_to ?? '', input.footer ?? '', tr ?? '[]', senders ?? '[]', now(),
    );
    if (input.daily_cap !== undefined) q.run('UPDATE projects SET daily_cap = ? WHERE slug = ?', input.daily_cap, slug);
  }
  audit(actor, 'save_project', { slug });
  return projectView(q.get('SELECT * FROM projects WHERE slug = ?', slug)!);
}

// ---------- contacts ----------

export function contactView(c: Row) {
  return { ...c, vars: json(c.vars, {}), tags: json<string[]>(c.tags, []) };
}

export function upsertContactRow(projectId: number, input: { email: string; name?: string; vars?: Record<string, unknown>; tags?: string[]; remove_tags?: string[]; kind?: 'subscriber' | 'prospect'; source?: string; country?: string }): Row {
  const email = normEmail(input.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(`invalid email "${input.email}"`);
  const existing = q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', projectId, email);
  const t = now();
  if (!existing) {
    const tags = [...new Set((input.tags ?? []).map(normTag))].filter((x) => !(input.remove_tags ?? []).map(normTag).includes(x));
    const { id } = q.run(
      'INSERT INTO contacts (project_id, email, name, vars, tags, status, kind, source, country, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      projectId, email, input.name ?? '', JSON.stringify(input.vars ?? {}), JSON.stringify(tags), 'subscribed', input.kind ?? 'subscriber', input.source ?? '', input.country ?? '', t, t,
    );
    return q.get('SELECT * FROM contacts WHERE id = ?', id)!;
  }
  const vars = { ...json(existing.vars, {}), ...(input.vars ?? {}) };
  for (const [k, v] of Object.entries(vars)) if (v === null) delete (vars as any)[k];
  const remove = new Set((input.remove_tags ?? []).map(normTag));
  const tags = [...new Set([...json<string[]>(existing.tags, []), ...(input.tags ?? []).map(normTag)])].filter((x) => !remove.has(x));
  q.run('UPDATE contacts SET name = ?, vars = ?, tags = ?, updated_at = ? WHERE id = ?',
    input.name ?? existing.name, JSON.stringify(vars), JSON.stringify(tags), t, existing.id);
  return q.get('SELECT * FROM contacts WHERE id = ?', existing.id)!;
}

export function saveContact(actor: Actor, input: { project: string; email: string; name?: string; vars?: Record<string, unknown>; tags?: string[]; remove_tags?: string[]; kind?: 'subscriber' | 'prospect' }) {
  const p = resolveProject(actor, input.project);
  const before = q.get('SELECT kind FROM contacts WHERE project_id = ? AND email = ?', p.id, normEmail(input.email));
  // Someone who signed up never becomes a cold target through this call.
  if (before?.kind === 'subscriber' && input.kind === 'prospect') fail('a subscriber cannot be turned into a prospect');
  if (!before && input.kind === 'prospect') fail('add prospects with import_prospects, which records where the address came from');
  const c = upsertContactRow(p.id, { ...input, kind: before ? undefined : input.kind });
  if (before?.kind === 'prospect' && input.kind === 'subscriber') becomeSubscriber(c.id);
  releaseHeldFor(c.id);
  return contactView(q.get('SELECT * FROM contacts WHERE id = ?', c.id)!);
}

export function findContact(actor: Actor, project: string, email: string): Row {
  const p = resolveProject(actor, project);
  return q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', p.id, normEmail(email)) ?? fail(`no contact ${email} in ${project}`, 404);
}

export function listContacts(actor: Actor, input: { project: string; tag?: string; status?: string; kind?: string; search?: string; limit?: number; offset?: number }) {
  const p = resolveProject(actor, input.project);
  const where = ['project_id = ?'];
  const params: unknown[] = [p.id];
  if (input.status) { where.push('status = ?'); params.push(input.status); }
  if (input.kind) { where.push('kind = ?'); params.push(input.kind); }
  if (input.tag) { where.push('EXISTS (SELECT 1 FROM json_each(contacts.tags) WHERE value = ?)'); params.push(normTag(input.tag)); }
  if (input.search) { where.push('(email LIKE ? OR name LIKE ?)'); params.push(`%${input.search}%`, `%${input.search}%`); }
  const total = q.get(`SELECT COUNT(*) AS n FROM contacts WHERE ${where.join(' AND ')}`, ...params)!.n;
  const rows = q.all(`SELECT * FROM contacts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, input.limit ?? 50, input.offset ?? 0);
  return { total, contacts: rows.map(contactView) };
}

export function getContact(actor: Actor, input: { project: string; email: string }) {
  const c = findContact(actor, input.project, input.email);
  return {
    ...contactView(c),
    enrollments: q.all(`SELECT e.id, e.campaign_id, c.name AS campaign, e.status, e.step_index, e.next_run_at, e.note
      FROM enrollments e JOIN campaigns c ON c.id = e.campaign_id WHERE e.contact_id = ? ORDER BY e.id DESC`, c.id),
    events: q.all('SELECT name, data, created_at FROM events WHERE contact_id = ? ORDER BY id DESC LIMIT 50', c.id).map((e) => ({ ...e, data: json(e.data, {}) })),
    messages: q.all('SELECT id, subject, status, error, channel, created_at, sent_at, opened_at, clicked_at, replied_at FROM messages WHERE contact_id = ? ORDER BY id DESC LIMIT 50', c.id),
  };
}

export function setContactStatus(actor: Actor, input: { project: string; email: string; status: 'subscribed' | 'unsubscribed' }) {
  const c = findContact(actor, input.project, input.email);
  // A prospect never asked for email, so their opt-out is final for keys and agents. A person can still correct a mistake.
  if (input.status === 'subscribed' && c.kind === 'prospect' && c.status !== 'subscribed' && !actor.person) fail(`this prospect is ${c.status} and stays blocked; only a person in the dashboard can change that`, 403);
  q.run('UPDATE contacts SET status = ?, updated_at = ? WHERE id = ?', input.status, now(), c.id);
  if (input.status !== 'subscribed') stopEnrollmentsFor(c.id, input.status);
  audit(actor, 'set_contact_status', { email: c.email, status: input.status });
  return contactView(q.get('SELECT * FROM contacts WHERE id = ?', c.id)!);
}

const suppressionHash = (projectId: number, email: string) => sha256(`suppressed:${projectId}:${normEmail(email)}`);
/** Opted out, bounced or complained in the past, and deleted since. */
export const isSuppressed = (projectId: number, email: string) => !!q.get('SELECT 1 FROM suppressed WHERE project_id = ? AND email_hash = ?', projectId, suppressionHash(projectId, email));

export function deleteContact(actor: Actor, input: { project: string; email: string }) {
  const c = findContact(actor, input.project, input.email);
  tx(() => {
    if (c.status !== 'subscribed') q.run('INSERT INTO suppressed (project_id, email_hash, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', c.project_id, suppressionHash(c.project_id, c.email), now());
    q.run(`UPDATE messages SET status = 'cancelled', error = 'contact deleted' WHERE contact_id = ? AND status IN ('queued', 'held')`, c.id);
    q.run('DELETE FROM contacts WHERE id = ?', c.id);
  });
  audit(actor, 'delete_contact', { email: c.email });
  return { deleted: c.email };
}

export function stopEnrollmentsFor(contactId: number, reason: string) {
  q.run(`UPDATE enrollments SET status = 'stopped', note = ?, updated_at = ? WHERE contact_id = ? AND status IN ('active', 'held')`, reason, now(), contactId);
  q.run(`UPDATE messages SET status = 'cancelled', error = ? WHERE contact_id = ? AND status IN ('queued', 'held')`, reason, contactId);
}

/** Cold enrollments end and cold emails still waiting are cancelled: used when a person replies or turns out to be a subscriber. */
export function stopColdFor(contactId: number, reason: string) {
  q.run(`UPDATE enrollments SET status = 'stopped', next_run_at = NULL, note = ?, updated_at = ? WHERE contact_id = ? AND status IN ('active', 'held')
    AND campaign_id IN (SELECT id FROM campaigns WHERE channel = 'cold')`, reason, now(), contactId);
  q.run(`UPDATE messages SET status = 'cancelled', error = ? WHERE contact_id = ? AND channel = 'cold' AND status IN ('queued', 'held')`, reason, contactId);
}

/** Their own app knows them now, so they are not a cold prospect any more. Their status (unsubscribed, bounced...) stays. */
export function becomeSubscriber(contactId: number) {
  const c = q.get('SELECT kind FROM contacts WHERE id = ?', contactId);
  if (!c || c.kind !== 'prospect') return;
  q.run(`UPDATE contacts SET kind = 'subscriber', updated_at = ? WHERE id = ?`, now(), contactId);
  stopColdFor(contactId, 'became a subscriber');
}

/** After a contact's vars change, held steps get another chance. */
export function releaseHeldFor(contactId: number) {
  const held = q.all(`SELECT id, enrollment_id FROM messages WHERE contact_id = ? AND status = 'held'`, contactId);
  for (const m of held) {
    q.run(`UPDATE messages SET status = 'cancelled', error = 'retried after contact update' WHERE id = ?`, m.id);
    if (m.enrollment_id) q.run(`UPDATE enrollments SET status = 'active', next_run_at = ?, note = '', updated_at = ? WHERE id = ? AND status = 'held'`, now(), now(), m.enrollment_id);
  }
}

// ---------- files ----------

export function uploadFile(actor: Actor, input: { project: string; filename: string; content_type?: string; content_base64: string }) {
  const p = resolveProject(actor, input.project);
  const buf = Buffer.from(input.content_base64, 'base64');
  if (!buf.length) fail('file is empty');
  if (buf.length > config.maxAttachmentBytes) fail('file is over 10 MB');
  const filename = input.filename.replace(/[/\\]/g, '_').slice(0, 200);
  const { id } = q.run('INSERT INTO files (project_id, filename, content_type, size, public_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    p.id, filename, input.content_type || 'application/octet-stream', buf.length, randomToken(12), now());
  mkdirSync(config.filesDir, { recursive: true });
  writeFileSync(join(config.filesDir, String(id)), buf);
  audit(actor, 'upload_file', { id, filename });
  return fileView(q.get('SELECT * FROM files WHERE id = ?', id)!);
}

export const fileUrl = (f: Row) => `${config.baseUrl}/f/${f.id}/${f.public_key}/${encodeURIComponent(f.filename)}`;
const fileView = (f: Row) => ({ id: f.id, filename: f.filename, content_type: f.content_type, size: f.size, url: fileUrl(f), created_at: f.created_at });

export function listFiles(actor: Actor, input: { project: string }) {
  const p = resolveProject(actor, input.project);
  return q.all('SELECT * FROM files WHERE project_id = ? ORDER BY id DESC', p.id).map(fileView);
}

export function deleteFile(actor: Actor, input: { file_id: number }) {
  const f = owned(actor, 'files', input.file_id);
  q.run('DELETE FROM files WHERE id = ?', f.id);
  rmSync(join(config.filesDir, String(f.id)), { force: true });
  return { deleted: f.id };
}

export function publicFile(id: number, key: string): { row: Row; data: Buffer } | null {
  const row = q.get('SELECT * FROM files WHERE id = ? AND public_key = ?', id, key);
  if (!row) return null;
  try { return { row, data: readFileSync(join(config.filesDir, String(id))) }; } catch { return null; }
}

// ---------- emails ----------

type FileRef = { file_id: number; as: 'attachment' | 'link' };

export function emailView(e: Row) {
  return { ...e, attachments: json<FileRef[]>(e.attachments, []), variables: variablesIn(e.subject, e.body) };
}

function checkFiles(projectId: number, refs: FileRef[] | undefined) {
  for (const r of refs ?? []) {
    const f = q.get('SELECT project_id FROM files WHERE id = ?', r.file_id) ?? fail(`file ${r.file_id} not found`, 404);
    if (f.project_id !== projectId) fail(`file ${r.file_id} belongs to another project`);
  }
}

export function createEmail(actor: Actor, input: { project: string; name: string; subject: string; format?: Format; body: string; attachments?: FileRef[] }) {
  const p = resolveProject(actor, input.project);
  checkFiles(p.id, input.attachments);
  const t = now();
  const { id } = q.run('INSERT INTO emails (project_id, name, subject, format, body, attachments, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    p.id, input.name, input.subject, input.format ?? 'text', input.body, JSON.stringify(input.attachments ?? []), t, t);
  audit(actor, 'create_email', { id, name: input.name });
  return emailView(q.get('SELECT * FROM emails WHERE id = ?', id)!);
}

export function updateEmail(actor: Actor, input: { email_id: number; name?: string; subject?: string; format?: Format; body?: string; attachments?: FileRef[] }) {
  const e = owned(actor, 'emails', input.email_id);
  checkFiles(e.project_id, input.attachments);
  q.run('UPDATE emails SET name = COALESCE(?, name), subject = COALESCE(?, subject), format = COALESCE(?, format), body = COALESCE(?, body), attachments = COALESCE(?, attachments), updated_at = ? WHERE id = ?',
    input.name, input.subject, input.format, input.body, input.attachments ? JSON.stringify(input.attachments) : undefined, now(), e.id);
  audit(actor, 'update_email', { id: e.id });
  return emailView(q.get('SELECT * FROM emails WHERE id = ?', e.id)!);
}

export function getEmail(actor: Actor, input: { email_id: number }) {
  const e = owned(actor, 'emails', input.email_id);
  const usedBy = q.all('SELECT DISTINCT c.id, c.name, c.status FROM steps s JOIN campaigns c ON c.id = s.campaign_id').filter((c) => campaignUsesEmail(c.id, e.id));
  return { ...emailView(e), used_by: usedBy };
}

export function listEmails(actor: Actor, input: { project: string }) {
  const p = resolveProject(actor, input.project);
  return q.all('SELECT id, name, subject, format, updated_at FROM emails WHERE project_id = ? ORDER BY id DESC', p.id);
}

export function deleteEmail(actor: Actor, input: { email_id: number }) {
  const e = owned(actor, 'emails', input.email_id);
  if (q.all('SELECT DISTINCT campaign_id FROM steps').some((r) => campaignUsesEmail(r.campaign_id, e.id))) fail('this email is used by a campaign; remove it from the campaign first');
  q.run('DELETE FROM emails WHERE id = ?', e.id);
  audit(actor, 'delete_email', { id: e.id });
  return { deleted: e.id };
}

function contactVars(c: Row): Record<string, unknown> {
  const vars = json<Record<string, unknown>>(c.vars, {});
  const first = (c.name || '').trim().split(/\s+/)[0] || '';
  return { ...vars, email: c.email, name: c.name || '', first_name: (vars.first_name as string) || first, vars };
}

type RenderOpts = { simple?: boolean; skipSubject?: boolean; utm?: Record<string, string> | null };

function renderFor(email: Row, project: Row, contact: Row | null, extraVars: Record<string, unknown> = {}, opts: RenderOpts = {}) {
  const refs = json<FileRef[]>(email.attachments, []);
  const files = refs.map((r) => ({ ref: r, row: q.get('SELECT * FROM files WHERE id = ?', r.file_id) })).filter((x) => x.row);
  const rendered = render({
    // A thread's later emails take the first email's subject, so their own subject (and its vars) is not looked at.
    subject: opts.skipSubject ? '' : email.subject,
    body: email.body,
    format: email.format,
    vars: { ...(contact ? contactVars(contact) : {}), ...extraVars },
    project: { name: project.name, footer: project.footer },
    unsubscribeUrl: contact ? unsubscribeUrl(contact.id) : `${config.baseUrl}/u/preview`,
    files: files.filter((x) => x.ref.as === 'link').map((x) => ({ filename: x.row!.filename, url: fileUrl(x.row!) })),
    simple: opts.simple,
  });
  // UTM goes into the stored message, so it shows in previews and is the same on Resend and SMTP. Our own links (unsubscribe, files) are left alone.
  if (opts.utm) {
    const tagged = tagLinks({ html: rendered.html, text: rendered.text }, opts.utm, { skip: ownUrl });
    rendered.html = tagged.html;
    rendered.text = tagged.text;
  }
  return { ...rendered, attachmentIds: files.filter((x) => x.ref.as !== 'link').map((x) => x.row!.id as number) };
}

const ownUrl = (url: string) => url.startsWith(`${config.baseUrl}/`) || url === config.baseUrl;

export function previewEmail(actor: Actor, input: { email_id?: number; project?: string; subject?: string; format?: Format; body?: string; contact_email?: string; vars?: Record<string, unknown> }) {
  let email: Row;
  let project: Row;
  if (input.email_id) {
    email = { ...owned(actor, 'emails', input.email_id) };
    project = q.get('SELECT * FROM projects WHERE id = ?', email.project_id)!;
    if (input.subject !== undefined) email.subject = input.subject;
    if (input.body !== undefined) email.body = input.body;
    if (input.format !== undefined) email.format = input.format;
  } else {
    project = resolveProject(actor, input.project ?? fail('give email_id, or project with subject and body'));
    email = { subject: input.subject ?? '', body: input.body ?? '', format: input.format ?? 'text', attachments: '[]' };
  }
  const contact = input.contact_email ? q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', project.id, normEmail(input.contact_email)) ?? null : null;
  const r = renderFor(email, project, contact, input.vars);
  return { subject: r.subject, html: r.html, text: r.text, missing_vars: r.missing, would_hold: r.missing.length > 0 };
}

export async function sendTest(actor: Actor, input: { email_id: number; to: string; contact_email?: string; vars?: Record<string, unknown>; sender?: string; campaign_id?: number }) {
  const e = owned(actor, 'emails', input.email_id);
  const project = q.get('SELECT * FROM projects WHERE id = ?', e.project_id)!;
  const campaign = input.campaign_id ? owned(actor, 'campaigns', input.campaign_id) : null;
  const sender = senderFor(project, input.sender ?? campaign?.sender);
  const to = normEmail(input.to);
  const allowed = json<string[]>(project.test_recipients, []);
  if (!actor.canSend && !allowed.includes(to)) fail(`this key can send tests only to the project's test recipients (${allowed.join(', ') || 'none set'})`, 403);
  const contact = input.contact_email ? q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', project.id, normEmail(input.contact_email)) ?? null : null;
  const r = renderFor(e, project, contact, input.vars, { simple: campaign?.channel === 'cold' });
  const tracking = campaign ? trackingOf(campaign) : NEW_TRACKING;
  const id = insertMessage({ project, contactId: null, emailId: e.id, to, subject: `[TEST] ${r.subject}`, html: r.html, text: r.text, attachmentIds: r.attachmentIds, isTest: true, sender, tracking });
  audit(actor, 'send_test', { email_id: e.id, to });
  await deliver(id);
  return { message: q.get('SELECT id, to_email, status, error FROM messages WHERE id = ?', id), missing_vars: r.missing };
}

// ---------- campaigns ----------

type Audience = { tags_any?: string[]; tags_all?: string[]; exclude_tags?: string[] };
type Variant = { when?: Cond; email_id: number; add_tags?: string[] };
type StepInput = {
  email_id?: number; delay_minutes?: number;
  skip_if?: Cond; only_if?: Cond; variants?: Variant[]; add_tags?: string[];
  window?: Window | 'any'; expire_minutes?: number;
};
type StepRules = { skip_if?: Cond; only_if?: Cond; variants?: Variant[]; add_tags?: string[]; window?: Window | 'any'; expire_minutes?: number; no_default?: boolean };
type Settings = { window?: Window; min_gap_minutes?: number; exit_if?: Cond; max_age_days?: number };
type SettingsInput = { window?: Window | null; min_gap_minutes?: number | null; exit_if?: Cond | null; max_age_days?: number | null };

const trackingOf = (c: Row): Tracking => (c.tracking ? json<Tracking>(c.tracking, OLD_TRACKING) : OLD_TRACKING);
const rulesOf = (s: Row): StepRules => json<StepRules>(s.rules, {});
const settingsOf = (c: Row): Settings => json<Settings>(c.settings, {});

/** Every email a step can send: its default plus each variant. */
function stepEmailIds(s: Row): number[] {
  const r = rulesOf(s);
  return [...(r.no_default ? [] : [s.email_id as number]), ...(r.variants ?? []).map((v) => v.email_id)];
}
function campaignUsesEmail(campaignId: number, emailId: number): boolean {
  return q.all('SELECT * FROM steps WHERE campaign_id = ?', campaignId).some((s) => stepEmailIds(s).includes(emailId));
}

export function campaignView(c: Row) {
  const rows = q.all('SELECT s.*, e.name AS email_name, e.subject FROM steps s JOIN emails e ON e.id = s.email_id WHERE s.campaign_id = ? ORDER BY s.position', c.id);
  const name = (id: number) => q.get('SELECT name, subject FROM emails WHERE id = ?', id);
  const steps = rows.map((s) => {
    const r = rulesOf(s);
    return {
      position: s.position, email_id: r.no_default ? null : s.email_id, delay_minutes: s.delay_minutes,
      email_name: r.no_default ? null : s.email_name, subject: r.no_default ? null : s.subject,
      ...(r.skip_if ? { skip_if: r.skip_if } : {}),
      ...(r.only_if ? { only_if: r.only_if } : {}),
      ...(r.variants?.length ? { variants: r.variants.map((v) => ({ ...v, email_name: name(v.email_id)?.name, subject: name(v.email_id)?.subject })) } : {}),
      ...(r.add_tags?.length ? { add_tags: r.add_tags } : {}),
      ...(r.window ? { window: r.window } : {}),
      ...(r.expire_minutes ? { expire_minutes: r.expire_minutes } : {}),
    };
  });
  const counts = Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM enrollments WHERE campaign_id = ? GROUP BY status', c.id).map((r) => [r.status, r.n]));
  const msgs = q.get(`SELECT COUNT(*) AS total,
      SUM(sent_at IS NOT NULL) AS sent,
      SUM(delivered_at IS NOT NULL) AS delivered, SUM(opened_at IS NOT NULL) AS opened, SUM(clicked_at IS NOT NULL) AS clicked,
      SUM(status = 'bounced') AS bounced, SUM(status = 'complained') AS complained, SUM(status = 'failed') AS failed, SUM(status = 'held') AS held, SUM(status = 'queued') AS queued
    FROM messages WHERE campaign_id = ? AND is_test = 0`, c.id)!;
  msgs.replied = q.get('SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND is_test = 0 AND replied_at IS NOT NULL', c.id)!.n;
  const triggers = q.all('SELECT id, event, action, enabled FROM triggers WHERE campaign_id = ?', c.id);
  const project = q.get('SELECT * FROM projects WHERE id = ?', c.project_id)!;
  const { settings, tracking: _t, ...rest } = c;
  const st = settingsOf(c);
  const tracking = trackingOf(c);
  return { ...rest, tracking, utm_example: utmParams(tracking, { id: c.id, name: c.name }, 1, null), cold_problems: c.channel === 'cold' ? coldProblems(c) : [], sender: c.sender || 'default', from: senderFor(project, c.sender).from, audience: json<Audience>(c.audience, {}), window: st.window ?? null, min_gap_minutes: st.min_gap_minutes ?? null, exit_if: st.exit_if ?? null, max_age_days: st.max_age_days ?? null, steps, enrollments: counts, messages: msgs, triggers };
}

function cleanTags(t: string[] | undefined): string[] | undefined {
  const out = [...new Set((t ?? []).map(normTag).filter(Boolean))];
  return out.length ? out : undefined;
}

function cleanSettings(input: SettingsInput, base: Settings): Settings {
  const out: Settings = { ...base };
  if (input.window !== undefined) { if (input.window === null) delete out.window; else try { out.window = cleanWindow(input.window); } catch (e: any) { fail(`window: ${e.message}`); } }
  if (input.min_gap_minutes !== undefined) { if (!input.min_gap_minutes) delete out.min_gap_minutes; else out.min_gap_minutes = input.min_gap_minutes; }
  if (input.exit_if !== undefined) { const c = cleanCond(input.exit_if); if (c) out.exit_if = c; else delete out.exit_if; }
  if (input.max_age_days !== undefined) { if (!input.max_age_days) delete out.max_age_days; else out.max_age_days = input.max_age_days; }
  return out;
}

function writeSteps(campaignId: number, kind: string, projectId: number, steps: StepInput[]) {
  if (kind === 'broadcast' && steps.length > 1) fail('a broadcast has exactly one email');
  const checkEmail = (id: number) => {
    const e = q.get('SELECT project_id FROM emails WHERE id = ?', id) ?? fail(`email ${id} not found`, 404);
    if (e.project_id !== projectId) fail(`email ${id} belongs to another project`);
  };
  const prepared = steps.map((s, i) => {
    const where = `step ${i + 1}`;
    const rules: StepRules = {};
    const variants = (s.variants ?? []).map((v) => {
      checkEmail(v.email_id);
      const when = cleanCond(v.when);
      const add = cleanTags(v.add_tags);
      return { ...(when ? { when } : {}), email_id: v.email_id, ...(add ? { add_tags: add } : {}) };
    });
    if (kind === 'broadcast' && (variants.length || s.skip_if || s.only_if || s.window || s.expire_minutes)) fail('a broadcast has one plain email: conditions, variants and windows are for sequences');
    if (s.email_id === undefined) {
      if (!variants.length) fail(`${where}: give email_id, or variants`);
      rules.no_default = true;
    } else checkEmail(s.email_id);
    const emailId = s.email_id ?? variants[0].email_id;
    // A variant with no "when" always matches, so anything after it can never be reached.
    const open = variants.findIndex((v) => !v.when);
    if (open !== -1 && open < variants.length - 1) fail(`${where}: variant ${open + 1} has no "when", so it always wins and the variants after it are never used`);
    const skip = cleanCond(s.skip_if); if (skip) rules.skip_if = skip;
    const only = cleanCond(s.only_if); if (only) rules.only_if = only;
    if (variants.length) rules.variants = variants;
    const add = cleanTags(s.add_tags); if (add) rules.add_tags = add;
    if (s.window) { if (s.window === 'any') rules.window = 'any'; else try { rules.window = cleanWindow(s.window); } catch (e: any) { fail(`${where} window: ${e.message}`); } }
    if (s.expire_minutes) rules.expire_minutes = s.expire_minutes;
    return { emailId, delay: kind === 'broadcast' ? 0 : Math.max(0, s.delay_minutes ?? 0), rules };
  });
  q.run('DELETE FROM steps WHERE campaign_id = ?', campaignId);
  prepared.forEach((s, i) => q.run('INSERT INTO steps (campaign_id, position, email_id, delay_minutes, rules) VALUES (?, ?, ?, ?, ?)', campaignId, i, s.emailId, s.delay, Object.keys(s.rules).length ? JSON.stringify(s.rules) : null));
}

type TrackingInput = Parameters<typeof cleanTracking>[0];
const COLD_WINDOW: Window = { from: '09:00', to: '16:30', timezone: 'contact', days: ['mon', 'tue', 'wed', 'thu', 'fri'] };

const cleanTrackingOrFail = (input: TrackingInput, base: Tracking): Tracking => {
  try { return cleanTracking(input, base); } catch (e: any) { return fail(`tracking: ${e.message}`); }
};

export function createCampaign(actor: Actor, input: { project: string; name: string; kind: 'sequence' | 'broadcast'; channel?: 'normal' | 'cold'; steps?: StepInput[]; email_id?: number; audience?: Audience; scheduled_at?: string; sender?: string; tracking?: TrackingInput } & SettingsInput) {
  const p = resolveProject(actor, input.project);
  const channel = input.channel ?? 'normal';
  if (channel === 'cold' && input.kind !== 'sequence') fail('a cold campaign must be a sequence');
  const sender = input.sender ? senderFor(p, input.sender).key : null;
  const steps = input.steps ?? (input.email_id ? [{ email_id: input.email_id }] : []);
  const settings = cleanSettings(input, {});
  if (input.kind === 'broadcast' && Object.keys(settings).length) fail('window, min_gap_minutes, exit_if and max_age_days are for sequences');
  // Cold email goes out in working hours of the person's own timezone unless told otherwise.
  if (channel === 'cold' && !settings.window) settings.window = COLD_WINDOW;
  const tracking = cleanTrackingOrFail(input.tracking ?? {}, NEW_TRACKING);
  return tx(() => {
    const t = now();
    const { id } = q.run('INSERT INTO campaigns (project_id, name, kind, channel, status, audience, scheduled_at, sender, settings, tracking, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      p.id, input.name, input.kind, channel, 'draft', JSON.stringify(input.audience ?? {}), input.scheduled_at ?? null, sender === 'default' ? null : sender, Object.keys(settings).length ? JSON.stringify(settings) : null, JSON.stringify(tracking), t, t);
    writeSteps(id, input.kind, p.id, steps);
    audit(actor, 'create_campaign', { id, name: input.name, kind: input.kind, channel });
    return campaignView(q.get('SELECT * FROM campaigns WHERE id = ?', id)!);
  });
}

export function updateCampaign(actor: Actor, input: { campaign_id: number; name?: string; steps?: StepInput[]; email_id?: number; audience?: Audience; scheduled_at?: string | null; sender?: string | null; tracking?: TrackingInput } & SettingsInput) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  if (c.kind === 'broadcast' && !['draft', 'scheduled'].includes(c.status)) fail('a broadcast cannot change once it has started sending');
  const project = q.get('SELECT * FROM projects WHERE id = ?', c.project_id)!;
  let sender: string | null | undefined;
  if (input.sender !== undefined) {
    const key = input.sender ? senderFor(project, input.sender).key : 'default';
    sender = key === 'default' ? null : key;
    if (c.channel === 'cold' && c.status === 'active' && !mailboxForSender(project, key)?.cold) fail('a running cold sequence can only be sent from a mailbox set up for cold email');
  }
  const senderChanged = sender !== undefined && sender !== c.sender;
  const touchesSettings = input.window !== undefined || input.min_gap_minutes !== undefined || input.exit_if !== undefined || input.max_age_days !== undefined;
  if (touchesSettings && c.kind === 'broadcast') fail('window, min_gap_minutes, exit_if and max_age_days are for sequences');
  const settings = touchesSettings ? cleanSettings(input, settingsOf(c)) : undefined;
  if (settings && c.channel === 'cold' && !settings.window) settings.window = COLD_WINDOW;
  const tracking = input.tracking ? JSON.stringify(cleanTrackingOrFail(input.tracking, trackingOf(c))) : undefined;
  return tx(() => {
    const steps = input.steps ?? (input.email_id ? [{ email_id: input.email_id }] : undefined);
    if (steps) writeSteps(c.id, c.kind, c.project_id, steps);
    if (senderChanged) q.run('UPDATE campaigns SET sender = ? WHERE id = ?', sender, c.id);
    if (settings) q.run('UPDATE campaigns SET settings = ? WHERE id = ?', Object.keys(settings).length ? JSON.stringify(settings) : null, c.id);
    if (tracking) q.run('UPDATE campaigns SET tracking = ? WHERE id = ?', tracking, c.id);
    q.run('UPDATE campaigns SET name = COALESCE(?, name), audience = COALESCE(?, audience), scheduled_at = ?, updated_at = ? WHERE id = ?',
      input.name, input.audience ? JSON.stringify(input.audience) : undefined, input.scheduled_at === undefined ? c.scheduled_at : input.scheduled_at, now(), c.id);
    // A sequence change asks for approval again before anything more goes out.
    if (c.status === 'active' && (steps || senderChanged || settings) && !actor.canSend) q.run(`UPDATE campaigns SET status = 'paused' WHERE id = ?`, c.id);
    audit(actor, 'update_campaign', { id: c.id });
    return campaignView(q.get('SELECT * FROM campaigns WHERE id = ?', c.id)!);
  });
}

/** Why a cold sequence cannot start yet (empty = ready). */
export function coldProblems(c: Row): string[] {
  const out: string[] = [];
  const project = q.get('SELECT * FROM projects WHERE id = ?', c.project_id)!;
  if (!q.get('SELECT 1 FROM steps WHERE campaign_id = ?', c.id)) out.push('add at least one email');
  let mb: Row | null = null;
  try { mb = mailboxForSender(project, c.sender); } catch { /* sender key no longer exists */ }
  if (!mb || !mb.cold) out.push('send it from a mailbox that is set up for cold email');
  else {
    if (mb.status !== 'ok') out.push(`the mailbox is not working${mb.last_error ? ` (${mb.last_error})` : ''}`);
    if (!mb.imap_host) out.push('the mailbox needs IMAP, so Raven can see replies and bounces');
  }
  if (!project.footer.trim()) out.push('the company needs a footer with a postal address');
  return out;
}

/**
 * Dry run of a sequence for a sample contact (an existing one, or just tags and vars): which email each step would send,
 * which it would skip and why, with tags added by earlier steps counted as if those emails had gone out.
 */
export function previewCampaign(actor: Actor, input: { campaign_id: number; contact_email?: string; tags?: string[]; vars?: Record<string, unknown>; name?: string }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  const project = q.get('SELECT * FROM projects WHERE id = ?', c.project_id)!;
  const existing = input.contact_email ? q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', c.project_id, normEmail(input.contact_email)) : null;
  const tags = new Set([...(existing ? contactTags(existing) : []), ...(input.tags ?? []).map(normTag)]);
  const vars = { ...(existing ? json<Record<string, unknown>>(existing.vars, {}) : {}), ...(input.vars ?? {}) };
  const sample = { email: input.contact_email ?? 'sample@example.com', name: input.name ?? existing?.name ?? '', vars: JSON.stringify(vars) };
  const settings = settingsOf(c);
  const exits = !!settings.exit_if && matches(settings.exit_if, [...tags], vars);
  const out: unknown[] = [];
  const cold = c.channel === 'cold';
  let firstSubject: string | null = null;
  for (const step of q.all('SELECT * FROM steps WHERE campaign_id = ? ORDER BY position', c.id)) {
    const rules = rulesOf(step);
    const d = decideStep(step, [...tags], vars);
    const window = rules.window === 'any' ? null : rules.window ?? settings.window ?? null;
    if (d.action === 'skip') { out.push({ position: step.position, delay_minutes: step.delay_minutes, action: 'skip', reason: d.reason }); continue; }
    const email = q.get('SELECT * FROM emails WHERE id = ?', d.email_id)!;
    const utm = utmParams(trackingOf(c), { id: c.id, name: c.name }, step.position + 1, d.variant === null ? null : d.variant + 1);
    const threaded = cold && firstSubject !== null;
    const r = renderFor(email, project, null, contactVars(sample), { simple: cold, skipSubject: threaded, utm });
    if (threaded) r.subject = threadSubject(firstSubject!);
    else if (cold && outsideThreadOf(sample)) r.subject = threadSubject(r.subject);
    firstSubject ??= r.subject;
    for (const t of d.add_tags) tags.add(t);
    out.push({ position: step.position, delay_minutes: step.delay_minutes, action: 'send', email_id: email.id, email_name: email.name, variant: d.variant === null ? 'default' : d.variant + 1, subject: r.subject, utm, missing_vars: r.missing, would_hold: r.missing.length > 0, window, adds_tags: d.add_tags });
  }
  return { campaign_id: c.id, contact: sample.email, would_exit_immediately: exits, min_gap_minutes: settings.min_gap_minutes ?? null, steps: out };
}

export function getCampaign(actor: Actor, input: { campaign_id: number }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  const view = campaignView(c);
  return { ...view, audience_size: c.kind === 'broadcast' ? audienceContacts(c.project_id, view.audience).length : undefined };
}

export function listCampaigns(actor: Actor, input: { project: string; status?: string }) {
  const p = resolveProject(actor, input.project);
  const rows = input.status ? q.all('SELECT * FROM campaigns WHERE project_id = ? AND status = ? ORDER BY id DESC', p.id, input.status) : q.all(`SELECT * FROM campaigns WHERE project_id = ? AND status != 'archived' ORDER BY id DESC`, p.id);
  return rows.map(campaignView);
}

/** Broadcasts and normal sequences only ever see subscribers; a cold sequence only prospects. */
function audienceContacts(projectId: number, a: Audience, kind: 'subscriber' | 'prospect' = 'subscriber'): Row[] {
  const any = (a.tags_any ?? []).map(normTag);
  const all = (a.tags_all ?? []).map(normTag);
  const none = (a.exclude_tags ?? []).map(normTag);
  return q.all(`SELECT * FROM contacts WHERE project_id = ? AND status = 'subscribed' AND kind = ?`, projectId, kind).filter((c) => {
    const tags: string[] = json(c.tags, []);
    return (!any.length || any.some((t) => tags.includes(t))) && all.every((t) => tags.includes(t)) && !none.some((t) => tags.includes(t));
  });
}

/** Starts a sequence, or schedules a broadcast. Needs a key that may send. */
export function activateCampaign(actor: Actor, input: { campaign_id: number; send_at?: string }) {
  if (!actor.canSend) fail('this key cannot start sending. Ask a person to approve it in the dashboard.', 403);
  const c = owned(actor, 'campaigns', input.campaign_id);
  if (!q.get('SELECT 1 FROM steps WHERE campaign_id = ?', c.id)) fail('the campaign has no emails yet');
  if (c.channel === 'cold') {
    const problems = coldProblems(c);
    if (problems.length) fail(`this cold sequence cannot start yet: ${problems.join('; ')}`);
  }
  const t = now();
  if (c.kind === 'sequence') {
    if (!['draft', 'paused'].includes(c.status)) fail(`cannot activate a ${c.status} sequence`);
    // An automatic UTM campaign name is fixed now, so renaming the campaign later does not split its reports.
    if (!c.approved_at && c.tracking) {
      const tr = trackingOf(c);
      if (tr.utm.on && !tr.utm.campaign) q.run('UPDATE campaigns SET tracking = ? WHERE id = ?', JSON.stringify({ ...tr, utm: { ...tr.utm, campaign: slugForUtm(c.name) || `campaign-${c.id}` } }), c.id);
    }
    q.run(`UPDATE campaigns SET status = 'active', approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`, actor.name, t, t, c.id);
  } else {
    if (c.status === 'paused') {
      q.run(`UPDATE campaigns SET status = 'sending', updated_at = ? WHERE id = ?`, t, c.id);
      audit(actor, 'resume_broadcast', { id: c.id });
      return campaignView(q.get('SELECT * FROM campaigns WHERE id = ?', c.id)!);
    }
    if (!['draft', 'scheduled'].includes(c.status)) fail(`this broadcast is already ${c.status}`);
    const at = input.send_at ?? c.scheduled_at ?? t;
    q.run(`UPDATE campaigns SET status = 'scheduled', scheduled_at = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`, at, actor.name, t, t, c.id);
  }
  audit(actor, 'activate_campaign', { id: c.id });
  return campaignView(q.get('SELECT * FROM campaigns WHERE id = ?', c.id)!);
}

export function pauseCampaign(actor: Actor, input: { campaign_id: number }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  if (c.kind === 'broadcast') {
    if (c.status === 'scheduled') q.run(`UPDATE campaigns SET status = 'draft', updated_at = ? WHERE id = ?`, now(), c.id);
    else if (c.status === 'sending') q.run(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ?`, now(), c.id);
    else fail(`cannot pause a ${c.status} broadcast`);
  } else {
    if (c.status !== 'active') fail(`cannot pause a ${c.status} sequence`);
    q.run(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ?`, now(), c.id);
  }
  audit(actor, 'pause_campaign', { id: c.id });
  return campaignView(q.get('SELECT * FROM campaigns WHERE id = ?', c.id)!);
}

export function archiveCampaign(actor: Actor, input: { campaign_id: number }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  q.run(`UPDATE campaigns SET status = 'archived', updated_at = ? WHERE id = ?`, now(), c.id);
  q.run(`UPDATE enrollments SET status = 'stopped', note = 'campaign archived', updated_at = ? WHERE campaign_id = ? AND status IN ('active','held')`, now(), c.id);
  q.run(`UPDATE triggers SET enabled = 0 WHERE campaign_id = ?`, c.id);
  audit(actor, 'archive_campaign', { id: c.id });
  return { archived: c.id };
}

export function enrollRow(campaign: Row, contact: Row): 'enrolled' | 'already' | 'unsubscribed' | 'wrong_kind' {
  // Cold sequences take prospects only; everything else takes subscribers only.
  if (contact.kind !== (campaign.channel === 'cold' ? 'prospect' : 'subscriber')) return 'wrong_kind';
  if (contact.status !== 'subscribed') return 'unsubscribed';
  const first = q.get('SELECT delay_minutes FROM steps WHERE campaign_id = ? ORDER BY position LIMIT 1', campaign.id);
  const t = now();
  const due = later(first?.delay_minutes ?? 0);
  const r = q.run(`INSERT INTO enrollments (campaign_id, contact_id, step_index, next_run_at, step_due_at, status, created_at, updated_at)
    VALUES (?, ?, 0, ?, ?, 'active', ?, ?) ON CONFLICT(campaign_id, contact_id) DO NOTHING`, campaign.id, contact.id, due, due, t, t);
  return r.changes ? 'enrolled' : 'already';
}

/** Adds contacts to a sequence by email, by audience tags, or both. A cold sequence takes imported prospects only and never creates contacts. */
export function enroll(actor: Actor, input: { campaign_id: number; emails?: string[]; audience?: Audience }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  if (c.kind !== 'sequence') fail('only sequences take enrollments; a broadcast sends to its audience');
  const cold = c.channel === 'cold';
  const contacts: Row[] = [];
  const result = { enrolled: 0, already: 0, unsubscribed: 0, wrong_kind: 0, unknown: 0 };
  for (const e of input.emails ?? []) {
    if (!cold) { contacts.push(upsertContactRow(c.project_id, { email: e })); continue; }
    const known = q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', c.project_id, normEmail(e));
    if (known) contacts.push(known); else result.unknown++;
  }
  if (input.audience) contacts.push(...audienceContacts(c.project_id, input.audience, cold ? 'prospect' : 'subscriber'));
  tx(() => { for (const ct of contacts) result[enrollRow(c, ct)]++; });
  audit(actor, 'enroll', { campaign_id: c.id, ...result });
  return result;
}

export function unenroll(actor: Actor, input: { campaign_id: number; email: string }) {
  const c = owned(actor, 'campaigns', input.campaign_id);
  const ct = q.get('SELECT id FROM contacts WHERE project_id = ? AND email = ?', c.project_id, normEmail(input.email)) ?? fail('contact not found', 404);
  q.run(`UPDATE enrollments SET status = 'stopped', note = 'removed', updated_at = ? WHERE campaign_id = ? AND contact_id = ?`, now(), c.id, ct.id);
  return { removed: input.email };
}

// ---------- triggers and events ----------

type TriggerAction = 'enroll' | 'unenroll' | 'tag' | 'untag';

export function createTrigger(actor: Actor, input: { project: string; event: string; action: TriggerAction; campaign_id?: number; tag?: string }) {
  const p = resolveProject(actor, input.project);
  if (input.action === 'enroll' || input.action === 'unenroll') {
    if (!input.campaign_id) fail(`${input.action} needs campaign_id`);
    const c = owned(actor, 'campaigns', input.campaign_id!);
    if (c.project_id !== p.id) fail('campaign belongs to another project');
    if (c.kind !== 'sequence') fail('triggers can only add contacts to sequences');
    if (c.channel === 'cold' && input.action === 'enroll') fail('a trigger cannot add people to a cold sequence: they are enrolled from imported prospects');
  } else if (!input.tag) fail(`${input.action} needs tag`);
  const { id } = q.run('INSERT INTO triggers (project_id, event, action, campaign_id, tag, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    p.id, input.event.trim(), input.action, input.campaign_id ?? null, input.tag ? normTag(input.tag) : null, now());
  audit(actor, 'create_trigger', { id, event: input.event, action: input.action });
  return q.get('SELECT * FROM triggers WHERE id = ?', id);
}

export function listTriggers(actor: Actor, input: { project: string }) {
  const p = resolveProject(actor, input.project);
  return q.all('SELECT t.*, c.name AS campaign_name FROM triggers t LEFT JOIN campaigns c ON c.id = t.campaign_id WHERE t.project_id = ? ORDER BY t.event, t.id', p.id);
}

export function setTriggerEnabled(actor: Actor, input: { trigger_id: number; enabled: boolean }) {
  const t = owned(actor, 'triggers', input.trigger_id);
  q.run('UPDATE triggers SET enabled = ? WHERE id = ?', input.enabled ? 1 : 0, t.id);
  return q.get('SELECT * FROM triggers WHERE id = ?', t.id);
}

export function deleteTrigger(actor: Actor, input: { trigger_id: number }) {
  const t = owned(actor, 'triggers', input.trigger_id);
  q.run('DELETE FROM triggers WHERE id = ?', t.id);
  audit(actor, 'delete_trigger', { id: t.id });
  return { deleted: t.id };
}

/**
 * The one call an app makes: "this happened to this person". Creates or updates the
 * contact, records the event and runs every matching trigger.
 */
export function trackEvent(actor: Actor, input: { project: string; email: string; event: string; name?: string; vars?: Record<string, unknown>; tags?: string[]; data?: Record<string, unknown> }) {
  const p = resolveProject(actor, input.project);
  return tx(() => {
    let contact = upsertContactRow(p.id, { email: input.email, name: input.name, vars: input.vars, tags: input.tags });
    // Their own app knows this person, so a prospect is a subscriber now. Done before triggers, which then see a subscriber.
    if (contact.kind === 'prospect') { becomeSubscriber(contact.id); contact = q.get('SELECT * FROM contacts WHERE id = ?', contact.id)!; }
    releaseHeldFor(contact.id);
    q.run('INSERT INTO events (project_id, contact_id, name, data, created_at) VALUES (?, ?, ?, ?, ?)', p.id, contact.id, input.event, JSON.stringify(input.data ?? {}), now());
    const ran: { trigger_id: number; action: string; result: string }[] = [];
    for (const t of q.all('SELECT * FROM triggers WHERE project_id = ? AND event = ? AND enabled = 1', p.id, input.event)) {
      const current = q.get('SELECT * FROM contacts WHERE id = ?', contact.id)!;
      let result = 'ok';
      if (t.action === 'tag') upsertContactRow(p.id, { email: current.email, tags: [t.tag] });
      else if (t.action === 'untag') upsertContactRow(p.id, { email: current.email, remove_tags: [t.tag] });
      else {
        const c = q.get('SELECT * FROM campaigns WHERE id = ?', t.campaign_id);
        if (!c) result = 'campaign missing';
        else if (t.action === 'enroll') result = c.channel === 'cold' ? 'wrong_kind' : enrollRow(c, current);
        else {
          q.run(`UPDATE enrollments SET status = 'stopped', note = ?, updated_at = ? WHERE campaign_id = ? AND contact_id = ? AND status IN ('active','held')`, `event ${input.event}`, now(), c.id, current.id);
          result = 'stopped';
        }
      }
      ran.push({ trigger_id: t.id, action: t.action, result });
    }
    return { contact: contactView(q.get('SELECT * FROM contacts WHERE id = ?', contact.id)!), triggers: ran };
  });
}

// ---------- messages ----------

type SenderInfo = ReturnType<typeof senderFor>;

function insertMessage(m: { project: Row; contactId: number | null; emailId: number | null; campaignId?: number; enrollmentId?: number; to: string; subject: string; html: string; text: string; attachmentIds: number[]; isTest?: boolean; status?: string; error?: string; sender: SenderInfo; tracking?: Tracking; channel?: 'normal' | 'cold'; inReplyTo?: string | null }) {
  // A message is bound to its connection when it is made: a mailbox (SMTP) or none (Resend). It never changes.
  const mailboxId = m.sender.mailbox_id;
  const rfcId = mailboxId ? `<raven.${randomToken(12)}@${m.sender.email.split('@').pop()}>` : null;
  const tr = m.tracking ?? NEW_TRACKING;
  return q.run(`INSERT INTO messages (project_id, contact_id, campaign_id, enrollment_id, email_id, is_test, to_email, from_addr, reply_to, subject, html, text, attachments, status, error, next_attempt_at, created_at, mailbox_id, rfc_message_id, in_reply_to, tracking, channel)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    m.project.id, m.contactId, m.campaignId ?? null, m.enrollmentId ?? null, m.emailId, m.isTest ? 1 : 0, m.to, m.sender.from, m.sender.reply_to, m.subject, m.html, m.text,
    JSON.stringify(m.attachmentIds), m.status ?? 'queued', m.error ?? null, now(), now(), mailboxId, rfcId, m.inReplyTo ?? null, JSON.stringify({ opens: tr.opens, clicks: tr.clicks }), m.channel ?? 'normal').id;
}

export function listMessages(actor: Actor, input: { project: string; campaign_id?: number; status?: string; engaged?: 'opened' | 'clicked'; email?: string; limit?: number; offset?: number }) {
  const p = resolveProject(actor, input.project);
  const where = ['m.project_id = ?'];
  const params: unknown[] = [p.id];
  if (input.campaign_id) { where.push('m.campaign_id = ?'); params.push(input.campaign_id); }
  if (input.status) { where.push('m.status = ?'); params.push(input.status); }
  // By time, not status: a clicked email was opened too, and one that bounced or drew a complaint later keeps its opens.
  if (input.engaged) where.push(input.engaged === 'clicked' ? 'm.clicked_at IS NOT NULL' : 'm.opened_at IS NOT NULL');
  if (input.email) { where.push('m.to_email = ?'); params.push(normEmail(input.email)); }
  const total = q.get(`SELECT COUNT(*) AS n FROM messages m WHERE ${where.join(' AND ')}`, ...params)!.n;
  const rows = q.all(`SELECT m.id, m.to_email, m.from_addr, m.subject, m.status, m.error, m.is_test, m.channel, m.mailbox_id, m.campaign_id, c.name AS campaign, m.created_at, m.sent_at, m.delivered_at, m.opened_at, m.clicked_at, m.replied_at
    FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ? OFFSET ?`, ...params, input.limit ?? 50, input.offset ?? 0);
  return { total, messages: rows };
}

export function getMessage(actor: Actor, input: { message_id: number }) {
  const m = q.get('SELECT * FROM messages WHERE id = ?', input.message_id) ?? fail('message not found', 404);
  checkProjectId(actor, m.project_id);
  return { ...m, attachments: json(m.attachments, []) };
}

export function retryMessage(actor: Actor, input: { message_id: number }) {
  if (!actor.canSend) fail('this key cannot resend', 403);
  const m = q.get('SELECT * FROM messages WHERE id = ?', input.message_id) ?? fail('message not found', 404);
  checkProjectId(actor, m.project_id);
  if (m.status !== 'failed') fail(`only failed messages can be retried (this one is ${m.status}); held ones go out again when the contact's vars are fixed`);
  // A person decided to send it again, so the "may have been sent" guard is lifted.
  q.run(`UPDATE messages SET status = 'queued', attempts = 0, next_attempt_at = ?, error = NULL, smtp_started_at = NULL WHERE id = ?`, now(), m.id);
  audit(actor, 'retry_message', { id: m.id });
  return { queued: m.id };
}

export function stats(actor: Actor, input: { project: string; days?: number }) {
  const p = resolveProject(actor, input.project);
  const since = new Date(Date.now() - (input.days ?? 30) * 86_400_000).toISOString();
  const contacts = Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM contacts WHERE project_id = ? GROUP BY status', p.id).map((r) => [r.status, r.n]));
  const messages = q.get(`SELECT COUNT(*) AS total, SUM(sent_at IS NOT NULL) AS sent, SUM(delivered_at IS NOT NULL) AS delivered, SUM(opened_at IS NOT NULL) AS opened,
    SUM(clicked_at IS NOT NULL) AS clicked, SUM(status='bounced') AS bounced, SUM(status='complained') AS complained, SUM(status='failed') AS failed, SUM(status='held') AS held, SUM(status='queued') AS queued, SUM(replied_at IS NOT NULL) AS replied
    FROM messages WHERE project_id = ? AND is_test = 0 AND created_at >= ?`, p.id, since);
  const campaigns = Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM campaigns WHERE project_id = ? GROUP BY status', p.id).map((r) => [r.status, r.n]));
  const events = q.all('SELECT name, COUNT(*) AS n FROM events WHERE project_id = ? AND created_at >= ? GROUP BY name ORDER BY n DESC', p.id, since);
  return { project: p.slug, days: input.days ?? 30, contacts, messages, campaigns, events, send_limits: sendLimits(p.id) };
}

// ---------- api keys ----------

export function createApiKey(actor: Actor, input: { name: string; project?: string; can_send?: boolean }) {
  if (actor.projectId !== null || !actor.canSend) fail('only the dashboard or an all-projects sending key can create keys', 403);
  const p = input.project ? resolveProject(actor, input.project) : null;
  const key = `rvn_${randomToken(24)}`;
  q.run('INSERT INTO api_keys (name, key_hash, prefix, project_id, can_send, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    input.name, sha256(key), key.slice(0, 8), p?.id ?? null, input.can_send ? 1 : 0, now());
  audit(actor, 'create_api_key', { name: input.name, project: p?.slug ?? '*', can_send: !!input.can_send });
  return { key, note: 'Shown once. Store it now.' };
}

export function listApiKeys(actor: Actor) {
  if (actor.projectId !== null) fail('not allowed', 403);
  return q.all('SELECT k.id, k.name, k.prefix, p.slug AS project, k.can_send, k.created_at, k.last_used_at FROM api_keys k LEFT JOIN projects p ON p.id = k.project_id ORDER BY k.id');
}

export function revokeApiKey(actor: Actor, input: { key_id: number }) {
  if (actor.projectId !== null || !actor.canSend) fail('not allowed', 403);
  q.run('DELETE FROM api_keys WHERE id = ?', input.key_id);
  audit(actor, 'revoke_api_key', { id: input.key_id });
  return { revoked: input.key_id };
}

export function actorForKey(key: string): Actor | null {
  const row = q.get('SELECT * FROM api_keys WHERE key_hash = ?', sha256(key));
  if (!row) return null;
  q.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now(), row.id);
  return { name: `key:${row.name}`, projectId: row.project_id, canSend: !!row.can_send };
}

// ---------- the worker ----------

type Decision = { action: 'skip'; reason: string } | { action: 'send'; email_id: number; variant: number | null; add_tags: string[] };

/** What a step does for a contact with these tags and vars: skip, or send which email. The same rules run at send time and in previews. */
function decideStep(step: Row, tags: string[], vars: Record<string, unknown>): Decision {
  const r = rulesOf(step);
  if (r.skip_if && matches(r.skip_if, tags, vars)) return { action: 'skip', reason: 'skip_if matched' };
  if (r.only_if && !matches(r.only_if, tags, vars)) return { action: 'skip', reason: 'only_if not met' };
  const i = (r.variants ?? []).findIndex((v) => matches(v.when, tags, vars));
  if (i !== -1) return { action: 'send', email_id: r.variants![i].email_id, variant: i, add_tags: [...(r.add_tags ?? []), ...(r.variants![i].add_tags ?? [])] };
  if (r.no_default) return { action: 'skip', reason: 'no variant matched' };
  return { action: 'send', email_id: step.email_id, variant: null, add_tags: r.add_tags ?? [] };
}

const contactTags = (c: Row) => json<string[]>(c.tags, []);

const threadSubject = (first: string) => (/^re:/i.test(first.trim()) ? first : `Re: ${first}`);
const MESSAGE_ID = /^<[^<>\s@]+@[^<>\s@]+>$/;
/** The Message-ID of an email sent outside Raven that this contact's cold sequence continues, or null. */
function outsideThreadOf(contact: Row): string | null {
  const v = json<Record<string, unknown>>(contact.vars, {}).thread_message_id;
  const id = typeof v === 'string' ? v.trim() : '';
  return MESSAGE_ID.test(id) ? id : null;
}

/** Cold sends allowed in any 24 hours: 5 on a new mailbox, 2 more for every earlier day it sent cold email, never above 30. */
/** Server-wide settings, changed by a person in the dashboard. */
export const SETTING_DEFAULTS = { cold_start: 5 };
export type ServerSettings = typeof SETTING_DEFAULTS;

export function getSettings(): ServerSettings {
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const r of q.all('SELECT key, value FROM settings')) if (r.key in SETTING_DEFAULTS) out[r.key] = json(r.value, out[r.key]);
  return out as ServerSettings;
}

export function saveSettings(actor: Actor, input: Partial<ServerSettings>) {
  if (actor.projectId !== null || !actor.person) fail('only a person in the dashboard can change settings', 403);
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || !(k in SETTING_DEFAULTS)) continue;
    q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
  }
  audit(actor, 'save_settings', input);
  return getSettings();
}

/** The cold ramp: cold_start on the first day, 2 more for every earlier day the mailbox sent cold email, at most 30 (or cold_start, if higher). */
export function coldCap(mailboxId: number, atMs = Date.now()): number {
  const today = new Date(atMs).toISOString().slice(0, 10);
  const days = q.get(`SELECT COUNT(DISTINCT substr(sent_at, 1, 10)) AS n FROM messages WHERE mailbox_id = ? AND channel = 'cold' AND is_test = 0 AND sent_at IS NOT NULL AND substr(sent_at, 1, 10) < ?`, mailboxId, today)!.n;
  const start = getSettings().cold_start;
  return Math.min(Math.max(30, start), start + 2 * Number(days));
}

/**
 * When may the next email go out through this sender's mailbox? Null = now (a Resend sender, or a mailbox with room).
 * Always at least a minute ahead when it says wait, so the worker never spins on it.
 */
function mailboxSlot(project: Row, senderKey: string | null, cold: boolean, dueMs: number): number | null {
  const MIN = 60_000;
  let mb: Row | null;
  try { mb = mailboxForSender(project, senderKey); } catch { return dueMs + 15 * MIN; } // the sender no longer exists
  if (!mb) return cold ? dueMs + 15 * MIN : null; // a cold sequence has no business on Resend
  if (mb.status !== 'ok' || (cold && !mb.cold)) return dueMs + 15 * MIN;
  if (!cold) return null;
  let until = 0;
  if (mb.next_cold_at && Date.parse(mb.next_cold_at) > dueMs) until = Date.parse(mb.next_cold_at);
  if (q.get(`SELECT 1 FROM messages WHERE mailbox_id = ? AND channel = 'cold' AND status = 'queued'`, mb.id)) until = Math.max(until, dueMs + MIN);
  const sent = q.all(`SELECT sent_at FROM messages WHERE mailbox_id = ? AND channel = 'cold' AND is_test = 0 AND sent_at >= ? ORDER BY sent_at`, mb.id, new Date(dueMs - 86_400_000).toISOString());
  const cap = coldCap(mb.id, dueMs);
  if (sent.length >= cap) until = Math.max(until, Date.parse(sent[sent.length - cap]!.sent_at) + 86_400_000);
  return until ? Math.max(until, dueMs + MIN) : null;
}

/** Turns due sequence steps and broadcasts into queued messages. */
export function scheduleDue(at = now()): number {
  let made = 0;
  // Broadcasts whose time has come: enroll the audience once, then send like a one-step sequence.
  for (const c of q.all(`SELECT * FROM campaigns WHERE kind = 'broadcast' AND status = 'scheduled' AND scheduled_at <= ?`, at)) {
    tx(() => {
      for (const ct of audienceContacts(c.project_id, json(c.audience, {}))) enrollRow(c, ct);
      q.run(`UPDATE campaigns SET status = 'sending', updated_at = ? WHERE id = ?`, now(), c.id);
    });
  }
  // Broadcast enrollments above are given the current time, which can be a moment past `at`.
  const dueAt = at > now() ? at : now();
  const dueMs = Date.parse(dueAt);
  const due = q.all(`SELECT e.*, c.project_id, c.kind, c.channel, c.sender, c.settings, c.tracking, c.name AS campaign_name FROM enrollments e JOIN campaigns c ON c.id = e.campaign_id
    WHERE e.status = 'active' AND e.next_run_at <= ? AND c.status IN ('active', 'sending') ORDER BY e.next_run_at LIMIT 500`, dueAt);
  for (const en of due) {
    tx(() => {
      const contact = q.get('SELECT * FROM contacts WHERE id = ?', en.contact_id);
      const steps = q.all('SELECT * FROM steps WHERE campaign_id = ? ORDER BY position', en.campaign_id);
      const settings = settingsOf(en);
      const stop = (note: string) => q.run(`UPDATE enrollments SET status = 'stopped', next_run_at = NULL, note = ?, updated_at = ? WHERE id = ?`, note, now(), en.id);
      if (!contact || contact.status !== 'subscribed') return stop(contact ? contact.status : 'contact deleted');
      // Cold goes to prospects only and everything else to subscribers only.
      if (contact.kind !== (en.channel === 'cold' ? 'prospect' : 'subscriber')) return stop('wrong kind of contact for this campaign');
      const project = q.get('SELECT * FROM projects WHERE id = ?', en.project_id)!;

      let idx: number = en.step_index;
      let stepDue: string = en.step_due_at ?? en.next_run_at;
      // A skipped step moves on to the next one, whose delay counts from when the skipped step was due.
      // The loop ends after one send, one wait (window, gap), or the end of the sequence.
      for (let guard = 0; guard <= steps.length; guard++) {
        const step = steps[idx];
        if (!step) {
          q.run(`UPDATE enrollments SET step_index = ?, status = 'done', next_run_at = NULL, note = '', updated_at = ? WHERE id = ?`, idx, now(), en.id);
          return;
        }
        const tags = contactTags(contact);
        const vars = json<Record<string, unknown>>(contact.vars, {});
        if (settings.exit_if && matches(settings.exit_if, tags, vars)) return stop('exit_if matched');
        if (settings.max_age_days && dueMs - Date.parse(en.created_at) > settings.max_age_days * 86_400_000) return stop(`older than ${settings.max_age_days} days`);

        const rules = rulesOf(step);
        const expiresAt = rules.expire_minutes ? Date.parse(stepDue) + rules.expire_minutes * 60_000 : null;
        let skip: string | null = null;
        let decision = decideStep(step, tags, vars);
        if (decision.action === 'skip') skip = decision.reason;
        else if (expiresAt !== null && dueMs > expiresAt) skip = 'send time missed (expire_minutes)';

        // Window and gap only matter when something would really be sent. Waiting leaves the step in place,
        // so every rule is checked again at the moment it goes out.
        let waitUntil: number | null = null;
        let waitNote = '';
        if (!skip) {
          const window = rules.window === 'any' ? undefined : rules.window ?? settings.window;
          if (window) {
            const open = nextOpen(window, new Date(dueMs), zoneFor(window, vars)).getTime();
            if (open > dueMs) { waitUntil = open; waitNote = 'waiting for the send window'; }
          }
          if (settings.min_gap_minutes) {
            const last = q.get(`SELECT MAX(created_at) AS t FROM messages WHERE campaign_id = ? AND contact_id = ? AND is_test = 0 AND status NOT IN ('cancelled', 'held', 'failed')`, en.campaign_id, contact.id)?.t as string | null;
            const ready = last ? Date.parse(last) + settings.min_gap_minutes * 60_000 : 0;
            if (ready > dueMs && ready > (waitUntil ?? 0)) { waitUntil = ready; waitNote = 'waiting for the minimum gap'; }
          }
          // The mailbox decides: it must work, and cold email is paced (gap between sends, one at a time, a daily cap that ramps up).
          const slot = mailboxSlot(project, en.sender, en.channel === 'cold', dueMs);
          if (slot !== null && slot > (waitUntil ?? 0)) { waitUntil = slot; waitNote = 'waiting for the mailbox'; }
          if (waitUntil !== null && expiresAt !== null && waitUntil > expiresAt) { skip = 'send time missed (expire_minutes)'; waitUntil = null; }
        }
        if (waitUntil !== null) {
          q.run('UPDATE enrollments SET step_index = ?, next_run_at = ?, step_due_at = ?, note = ?, updated_at = ? WHERE id = ?', idx, new Date(waitUntil).toISOString(), stepDue, waitNote, now(), en.id);
          return;
        }

        if (skip) {
          q.run('INSERT INTO events (project_id, contact_id, name, data, created_at) VALUES (?, ?, ?, ?, ?)', en.project_id, contact.id, 'raven.step_skipped', JSON.stringify({ campaign_id: en.campaign_id, step: idx + 1, reason: skip }), now());
          const next = steps[idx + 1];
          if (!next) {
            q.run(`UPDATE enrollments SET step_index = ?, status = 'done', next_run_at = NULL, note = ?, updated_at = ? WHERE id = ?`, idx + 1, `last step skipped: ${skip}`, now(), en.id);
            return;
          }
          idx++;
          stepDue = later(next.delay_minutes, Date.parse(stepDue));
          if (Date.parse(stepDue) <= dueMs) continue; // already due: decide it now
          q.run('UPDATE enrollments SET step_index = ?, next_run_at = ?, step_due_at = ?, note = ?, updated_at = ? WHERE id = ?', idx, stepDue, stepDue, '', now(), en.id);
          return;
        }

        decision = decision as Extract<Decision, { action: 'send' }>;
        const email = q.get('SELECT * FROM emails WHERE id = ?', decision.email_id)!;
        const cold = en.channel === 'cold';
        // Later emails of a cold thread reply to the last one we sent, under the first subject.
        const earlier = cold ? q.all(`SELECT subject, rfc_message_id FROM messages WHERE enrollment_id = ? AND mailbox_id IS NOT NULL AND sent_at IS NOT NULL AND is_test = 0 ORDER BY id`, en.id) : [];
        const utm = utmParams(trackingOf({ tracking: en.tracking }), { id: en.campaign_id, name: en.campaign_name }, idx + 1, decision.variant === null ? null : decision.variant + 1);
        const r = renderFor(email, project, contact, {}, { simple: cold, skipSubject: earlier.length > 0, utm });
        if (earlier.length) r.subject = threadSubject(earlier[0]!.subject);
        // A cold sequence can pick up a thread that began outside Raven: the contact's thread_message_id.
        const outside = cold && !earlier.length ? outsideThreadOf(contact) : null;
        if (outside) r.subject = threadSubject(r.subject);
        const base = {
          project, contactId: contact.id, emailId: email.id, campaignId: en.campaign_id, enrollmentId: en.id, sender: senderFor(project, en.sender), to: contact.email,
          subject: r.subject, html: r.html, text: r.text, attachmentIds: r.attachmentIds, tracking: trackingOf({ tracking: en.tracking }),
          channel: cold ? 'cold' as const : 'normal' as const, inReplyTo: earlier.length ? earlier.at(-1)!.rfc_message_id as string | null : outside,
        };
        if (r.missing.length) {
          const note = `missing: ${r.missing.join(', ')}`;
          insertMessage({ ...base, status: 'held', error: note });
          q.run(`UPDATE enrollments SET status = 'held', step_index = ?, step_due_at = ?, note = ?, updated_at = ? WHERE id = ?`, idx, stepDue, note, now(), en.id);
          return;
        }
        insertMessage(base);
        made++;
        if (cold) q.run('UPDATE mailboxes SET next_cold_at = ? WHERE id = ?', new Date(dueMs + (4 + Math.random() * 7) * 60_000).toISOString(), base.sender.mailbox_id);
        if (decision.add_tags.length) upsertContactRow(en.project_id, { email: contact.email, tags: decision.add_tags });
        const next = steps[idx + 1];
        if (next) {
          const nd = later(next.delay_minutes, dueMs);
          q.run('UPDATE enrollments SET step_index = ?, next_run_at = ?, step_due_at = ?, note = ?, updated_at = ? WHERE id = ?', idx + 1, nd, nd, '', now(), en.id);
        } else q.run(`UPDATE enrollments SET step_index = ?, status = 'done', next_run_at = NULL, note = '', updated_at = ? WHERE id = ?`, idx + 1, now(), en.id);
        return;
      }
    });
  }
  // Broadcasts with nothing left to do are finished.
  q.run(`UPDATE campaigns SET status = 'sent', updated_at = ? WHERE kind = 'broadcast' AND status = 'sending'
    AND NOT EXISTS (SELECT 1 FROM enrollments WHERE campaign_id = campaigns.id AND status = 'active')
    AND NOT EXISTS (SELECT 1 FROM messages WHERE campaign_id = campaigns.id AND status = 'queued')`, now());
  return made;
}

const inFlight = new Set<number>();

/** Sends one queued message. A second call for a message that is being sent right now does nothing. */
export async function deliver(messageId: number): Promise<void> {
  if (inFlight.has(messageId)) return;
  inFlight.add(messageId);
  try { await deliverNow(messageId); } finally { inFlight.delete(messageId); }
}

async function deliverNow(messageId: number): Promise<void> {
  const m = q.get('SELECT * FROM messages WHERE id = ?', messageId);
  if (!m || m.status !== 'queued') return;
  if (m.campaign_id && !m.is_test) {
    const c = q.get('SELECT status FROM campaigns WHERE id = ?', m.campaign_id);
    if (c && !['active', 'sending'].includes(c.status)) return; // paused: wait
  }
  if (m.campaign_id && !m.is_test && m.contact_id) {
    // A contact who matches the campaign's exit_if after the email was queued does not get it.
    const exit = settingsOf(q.get('SELECT settings FROM campaigns WHERE id = ?', m.campaign_id) ?? {}).exit_if;
    const ct = exit ? q.get('SELECT tags, vars FROM contacts WHERE id = ?', m.contact_id) : null;
    if (exit && ct && matches(exit, contactTags(ct), json(ct.vars, {}))) {
      q.run(`UPDATE messages SET status = 'cancelled', error = 'exit_if matched' WHERE id = ?`, m.id);
      if (m.enrollment_id) q.run(`UPDATE enrollments SET status = 'stopped', next_run_at = NULL, note = 'exit_if matched', updated_at = ? WHERE id = ? AND status IN ('active', 'held')`, now(), m.enrollment_id);
      return;
    }
  }
  if (m.contact_id) {
    const ct = q.get('SELECT status, kind FROM contacts WHERE id = ?', m.contact_id);
    if (ct && ct.status !== 'subscribed') {
      q.run(`UPDATE messages SET status = 'cancelled', error = ? WHERE id = ?`, `contact ${ct.status}`, m.id);
      return;
    }
    // The last check before anything leaves: cold goes to prospects only, everything else to subscribers only,
    // and a cold email can only go out through a mailbox, never Resend.
    if (ct && (ct.kind === 'prospect') !== (m.channel === 'cold')) {
      q.run(`UPDATE messages SET status = 'cancelled', error = ? WHERE id = ?`, `${ct.kind} cannot get a ${m.channel} email`, m.id);
      return;
    }
  }
  if (m.channel === 'cold' && !m.mailbox_id) {
    q.run(`UPDATE messages SET status = 'failed', error = 'a cold email needs a mailbox' WHERE id = ?`, m.id);
    return;
  }
  const project = q.get('SELECT * FROM projects WHERE id = ?', m.project_id)!;
  const attachments = json<number[]>(m.attachments, []).flatMap((id) => {
    const f = q.get('SELECT * FROM files WHERE id = ?', id);
    if (!f) return [];
    try { return [{ filename: f.filename, content: readFileSync(join(config.filesDir, String(id))).toString('base64') }]; } catch { return []; }
  });
  const unsub = m.contact_id ? unsubscribeUrl(m.contact_id) : `${config.baseUrl}/u/preview`;
  let apiKey = '';
  let mailbox: MailboxConfig | undefined;
  let html: string = m.html;
  if (m.mailbox_id) {
    // SMTP. Whatever goes wrong here ends in "failed" or "waiting", never in Resend.
    const mb = q.get('SELECT * FROM mailboxes WHERE id = ?', m.mailbox_id);
    const fail = (why: string) => q.run(`UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'`, why, m.id);
    if (!mb) return void fail('the mailbox this email was made for was removed');
    if (mb.status !== 'ok') return; // waits until the mailbox is fixed
    mailbox = mailboxConfig(mb) ?? undefined;
    if (!mailbox) return void fail('the saved mailbox password cannot be read (did RAVEN_SECRET change?); connect the mailbox again');
    if (m.smtp_started_at) return void fail('may have been sent: the server stopped while this email was being sent. Check the mailbox\'s Sent folder before sending it again');
    // Claim it: only one caller can start an SMTP send of this message, and the mark survives a crash.
    const claim = q.run(`UPDATE messages SET smtp_started_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued' AND smtp_started_at IS NULL`, now(), m.id);
    if (!claim.changes) return;
    // Open image and click links are added to what is sent, not to what is stored, so previews never count as opens.
    const tr = json<{ opens: boolean; clicks: boolean }>(m.tracking, { opens: false, clicks: false });
    if (tr.opens || tr.clicks) html = trackHtml(m.html, { messageId: m.id, opens: tr.opens, clicks: tr.clicks, skip: (url) => url.startsWith(`${config.baseUrl}/u/`) });
  } else {
    // A company key that cannot be read (RAVEN_SECRET changed) fails the send: never fall back to another account.
    apiKey = project.resend_key ? unseal(project.resend_key) ?? '' : config.resendApiKey;
    q.run('UPDATE messages SET attempts = attempts + 1 WHERE id = ?', m.id);
  }
  const res = await transport()({
    messageId: m.id,
    apiKey,
    mailbox,
    rfcMessageId: m.rfc_message_id ?? undefined,
    inReplyTo: m.in_reply_to,
    // Messages keep the sender they were queued with; old rows (before senders) use the project default.
    from: m.from_addr || senderFor(project, null).from,
    to: m.to_email,
    replyTo: (m.from_addr ? m.reply_to : senderFor(project, null).reply_to) || undefined,
    subject: m.subject,
    html,
    text: m.text,
    headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    attachments,
  });
  if (res.ok) {
    // A webhook can beat this answer (handleResendEvent): keep the status and time it already set.
    q.run(`UPDATE messages SET status = CASE WHEN status = 'queued' THEN 'sent' ELSE status END, provider_id = ?, sent_at = COALESCE(sent_at, ?), error = CASE WHEN status = 'queued' THEN NULL ELSE error END WHERE id = ?`, res.providerId, now(), m.id);
  } else if (res.mailboxDown && m.mailbox_id) {
    // The login was refused: the mailbox is marked, and this email waits for it without using up an attempt.
    q.run(`UPDATE mailboxes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`, res.error, now(), m.mailbox_id);
    q.run(`UPDATE messages SET error = ?, smtp_started_at = NULL, attempts = MAX(0, attempts - 1) WHERE id = ? AND status = 'queued'`, res.error, m.id);
  } else if (res.bounced) {
    // The server said this address does not exist: the same as a permanent bounce.
    applyBounce(q.get('SELECT * FROM messages WHERE id = ?', m.id)!, { status: 'bounced', reason: res.error, suppress: true, clearDelivered: true });
  } else if (res.retry && m.attempts + 1 < 5) {
    q.run(`UPDATE messages SET error = ?, next_attempt_at = ?, smtp_started_at = NULL WHERE id = ? AND status = 'queued'`, res.error, later(2 ** m.attempts), m.id);
  } else {
    q.run(`UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'`, res.error, m.id);
  }
}

/** Emails sent in the last 24 hours (rolling), overall or for one project. */
function sentLast24h(projectId?: number): number {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  // Cold email has its own cap per mailbox, so it is not counted in the server-wide one; a company's own cap counts everything.
  return Number(projectId === undefined
    ? q.get(`SELECT COUNT(*) AS n FROM messages WHERE sent_at >= ? AND channel != 'cold'`, since)!.n
    : q.get('SELECT COUNT(*) AS n FROM messages WHERE sent_at >= ? AND project_id = ?', since, projectId)!.n);
}

/** Send limits: the global cap (RAVEN_DAILY_CAP, 0 = none) and each project's daily_cap, over a rolling 24 hours. */
export function sendLimits(projectId?: number) {
  const proj = projectId === undefined ? null : q.get('SELECT daily_cap FROM projects WHERE id = ?', projectId);
  return {
    global: { limit: config.dailyCap || null, used: sentLast24h() },
    project: projectId === undefined ? null : { limit: (proj?.daily_cap as number | null) ?? null, used: sentLast24h(projectId) },
  };
}

/** Sends queued messages, oldest first, until a daily cap is reached; the rest wait (and go as older sends age out of the 24 hours). */
export async function sendQueued(limit = 100): Promise<number> {
  let globalLeft = config.dailyCap > 0 ? config.dailyCap - sentLast24h() : Infinity;
  const left = new Map<number, number>();
  for (const p of q.all('SELECT id, daily_cap FROM projects WHERE daily_cap IS NOT NULL')) left.set(p.id, p.daily_cap - sentLast24h(p.id));
  const blocked = [...left].filter(([, n]) => n <= 0).map(([id]) => id);
  // A mailbox that is not working keeps its messages waiting, without blocking anyone else or filling the batch.
  const rows = q.all(`SELECT id, project_id, channel FROM messages WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    AND (mailbox_id IS NULL OR mailbox_id NOT IN (SELECT id FROM mailboxes WHERE status != 'ok'))
    ${blocked.length ? `AND project_id NOT IN (${blocked.join(',')})` : ''} ${globalLeft <= 0 ? `AND channel = 'cold'` : ''} ORDER BY id LIMIT ?`, now(), limit);
  let tried = 0;
  for (const r of rows) {
    const isCold = r.channel === 'cold';
    if (globalLeft <= 0 && !isCold) continue;
    if ((left.get(r.project_id) ?? 1) <= 0) continue;
    if (tried++ > 0 && config.sendGapMs) await new Promise((res) => setTimeout(res, config.sendGapMs));
    await deliver(r.id);
    if (q.get('SELECT sent_at FROM messages WHERE id = ?', r.id)?.sent_at) {
      if (!isCold) globalLeft--;
      if (left.has(r.project_id)) left.set(r.project_id, left.get(r.project_id)! - 1);
    }
  }
  return tried;
}

/**
 * An SMTP server does not report delivery. When the mailbox is watched over IMAP, an email counts as delivered once a day has
 * passed with no bounce and the mailbox was checked after that moment. Without IMAP it stays "sent".
 */
export function markSmtpDelivered(at = Date.now()): number {
  const rows = q.all(`SELECT m.id, m.sent_at, mb.last_checked_at FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
    WHERE m.status = 'sent' AND m.sent_at <= ? AND mb.imap_host IS NOT NULL AND mb.last_checked_at IS NOT NULL`, new Date(at - 86_400_000).toISOString());
  let n = 0;
  for (const r of rows) {
    const deliveredAt = new Date(Date.parse(r.sent_at) + 86_400_000).toISOString();
    if (r.last_checked_at < deliveredAt) continue;
    n += q.run(`UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'sent'`, deliveredAt, r.id).changes;
  }
  return n;
}

let running = false;
let again = false;
export async function tick(): Promise<void> {
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      scheduleDue();
      markSmtpDelivered();
      await sendQueued();
    } while (again);
  } catch (e) {
    console.error('[raven] worker tick failed', e);
  } finally {
    running = false;
  }
}

// ---------- inbound: unsubscribe and provider webhooks ----------

export function unsubscribeContact(contactId: number): Row | null {
  const c = q.get('SELECT * FROM contacts WHERE id = ?', contactId);
  if (!c) return null;
  if (c.status === 'subscribed') {
    q.run(`UPDATE contacts SET status = 'unsubscribed', updated_at = ? WHERE id = ?`, now(), c.id);
    stopEnrollmentsFor(c.id, 'unsubscribed');
    q.run('INSERT INTO events (project_id, contact_id, name, data, created_at) VALUES (?, ?, ?, ?, ?)', c.project_id, c.id, 'unsubscribed', '{}', now());
  }
  return q.get('SELECT p.name FROM projects p WHERE p.id = ?', c.project_id) ?? null;
}

const RESEND_EVENTS = new Set(['email.delivered', 'email.opened', 'email.clicked', 'email.bounced', 'email.complained', 'email.failed']);

/**
 * The message an event is about: by Resend's email id, else by the `raven_message` tag every send carries. The tag covers
 * an event that arrives before the send call's answer was stored (or whose answer was lost); it also proves the email
 * went out, so the message is marked sent and is not retried.
 */
function messageForEvent(data: any, projectId?: number): Row | undefined {
  const providerId = data?.email_id;
  if (typeof providerId !== 'string' || !providerId) return undefined;
  const known = q.get('SELECT * FROM messages WHERE provider_id = ?', providerId);
  if (known) return projectId === undefined || known.project_id === projectId ? known : undefined;
  const tags = data.tags;
  const tag = Array.isArray(tags) ? tags.find((t: any) => t?.name === 'raven_message')?.value : tags?.raven_message;
  if (!/^\d{1,15}$/.test(String(tag ?? ''))) return undefined;
  const m = q.get(`SELECT * FROM messages WHERE id = ? AND provider_id IS NULL AND attempts > 0`, Number(tag));
  if (projectId !== undefined && m && m.project_id !== projectId) return undefined;
  // The Resend account may be shared: another Raven (e.g. a local one) could use the same message ids.
  const to = [data.to].flat().map((a) => String(a ?? '').toLowerCase());
  if (!m || !to.includes(String(m.to_email).toLowerCase())) return undefined;
  q.run(`UPDATE messages SET provider_id = ?, sent_at = COALESCE(sent_at, ?), status = CASE WHEN status IN ('queued', 'failed') THEN 'sent' ELSE status END, error = NULL WHERE id = ?`, providerId, now(), m.id);
  return q.get('SELECT * FROM messages WHERE id = ?', m.id);
}

/**
 * Applies one Resend webhook event to its message. `deliveryId` is the svix-id: a redelivery of an applied event does
 * nothing. Events for emails Raven did not send (the Resend account may be shared with other apps) are ignored.
 * `projectId`: the event came in on that company's own webhook, so it may only touch that company's messages.
 */
export function handleResendEvent(evt: { type: string; created_at?: string; data?: any }, deliveryId?: string, projectId?: number): { ok?: true; ignored?: true; duplicate?: true } {
  if (!RESEND_EVENTS.has(evt?.type)) return { ignored: true };
  return tx(() => {
    const m = messageForEvent(evt.data, projectId);
    if (!m) return { ignored: true };
    if (deliveryId) {
      const r = q.run('INSERT INTO webhook_events (id, type, message_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING', deliveryId, evt.type, m.id, now());
      if (!r.changes) return { duplicate: true };
    }
    applyResendEvent(evt, m);
    return { ok: true };
  });
}

/**
 * A message bounced or was complained about. `suppress`: the address is dead (permanent bounce, complaint), so the contact is
 * marked and their sequences stop; otherwise only this email is marked. Shared by Resend webhooks and SMTP (send-time
 * refusals and bounce mails read over IMAP).
 */
export function applyBounce(m: Row, o: { status: 'bounced' | 'complained'; reason: string; suppress: boolean; clearDelivered?: boolean }) {
  q.run(`UPDATE messages SET status = ?, error = ?${o.clearDelivered ? ', delivered_at = NULL' : ''} WHERE id = ? AND status != 'complained'`, o.status, o.reason, m.id);
  if (o.suppress && m.contact_id && !m.is_test) {
    q.run(`UPDATE contacts SET status = ?, updated_at = ? WHERE id = ? AND status != 'complained'`, o.status, now(), m.contact_id);
    stopEnrollmentsFor(m.contact_id, o.status);
  }
  if (m.channel === 'cold' && m.mailbox_id && o.status === 'bounced') pauseIfBouncing(m.mailbox_id);
}

/** A mailbox whose cold email bounces too much stops sending: 3 or more bounces and over 3% of its last 100 cold emails. */
function pauseIfBouncing(mailboxId: number) {
  const last = q.all(`SELECT status FROM messages WHERE mailbox_id = ? AND channel = 'cold' AND is_test = 0 AND (sent_at IS NOT NULL OR status = 'bounced') ORDER BY COALESCE(sent_at, created_at) DESC, id DESC LIMIT 100`, mailboxId);
  const bounced = last.filter((r) => r.status === 'bounced').length;
  if (bounced < 3 || bounced / last.length <= 0.03) return;
  const mb = q.get('SELECT * FROM mailboxes WHERE id = ?', mailboxId);
  if (!mb) return;
  const paused = q.run(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE channel = 'cold' AND status = 'active' AND project_id = ?
    AND (sender = ? OR (sender IS NULL AND ? = (SELECT default_mailbox_id FROM projects WHERE id = campaigns.project_id)))`, now(), mb.project_id, mailboxKey(mb.id), mb.id).changes;
  const reason = `Cold sequences paused: ${bounced} of the last ${last.length} cold emails bounced (${Math.round((bounced / last.length) * 100)}%). Check the list of prospects before starting again.`;
  q.run('UPDATE mailboxes SET last_error = ?, updated_at = ? WHERE id = ?', reason, now(), mb.id);
  if (paused) audit({ name: 'raven', projectId: null, canSend: true }, 'auto_pause', { mailbox_id: mb.id, bounced, of: last.length, campaigns_paused: paused });
}

/**
 * An open or a click seen by our own tracking (SMTP only). Moves the status forward only, never over bounced, complained or
 * failed, and shows the message was delivered if nothing else said so.
 */
export function recordEngagement(messageId: number, kind: 'open' | 'click', at = now()) {
  if (kind === 'open') {
    q.run(`UPDATE messages SET opened_at = COALESCE(opened_at, ?), delivered_at = COALESCE(delivered_at, ?), status = CASE WHEN status IN ('sent','delivered') THEN 'opened' ELSE status END WHERE id = ? AND sent_at IS NOT NULL AND status != 'bounced'`, at, at, messageId);
  } else {
    q.run(`UPDATE messages SET clicked_at = COALESCE(clicked_at, ?), opened_at = COALESCE(opened_at, ?), delivered_at = COALESCE(delivered_at, ?), status = CASE WHEN status IN ('sent','delivered','opened') THEN 'clicked' ELSE status END WHERE id = ? AND sent_at IS NOT NULL AND status != 'bounced'`, at, at, at, messageId);
  }
}

function applyResendEvent(evt: { type: string; created_at?: string; data?: any }, m: Row) {
  const t = Date.parse(evt.created_at ?? '');
  const at = Number.isNaN(t) ? now() : new Date(t).toISOString();
  // Events can arrive in any order, so a status only moves forward.
  switch (evt.type) {
    case 'email.delivered':
      q.run(`UPDATE messages SET delivered_at = COALESCE(delivered_at, ?), status = CASE WHEN status = 'sent' THEN 'delivered' ELSE status END WHERE id = ?`, at, m.id);
      break;
    case 'email.opened':
      q.run(`UPDATE messages SET opened_at = COALESCE(opened_at, ?), status = CASE WHEN status IN ('sent','delivered') THEN 'opened' ELSE status END WHERE id = ?`, at, m.id);
      break;
    case 'email.clicked':
      q.run(`UPDATE messages SET clicked_at = COALESCE(clicked_at, ?), opened_at = COALESCE(opened_at, ?), status = CASE WHEN status IN ('sent','delivered','opened') THEN 'clicked' ELSE status END WHERE id = ?`, at, at, m.id);
      break;
    case 'email.bounced':
    case 'email.complained': {
      const status = evt.type === 'email.bounced' ? 'bounced' : 'complained';
      // Only a Permanent bounce means the address is dead. Transient (mailbox full...) and Undetermined ones, or a missing
      // type, mark this email only: the contact stays subscribed and their campaigns go on.
      applyBounce(m, { status, reason: evt.data?.bounce?.message ?? status, suppress: status === 'complained' || evt.data?.bounce?.type === 'Permanent' });
      break;
    }
    case 'email.failed':
      q.run(`UPDATE messages SET status = 'failed', error = ? WHERE id = ?`, evt.data?.failed?.reason ?? 'failed', m.id);
      break;
  }
}
