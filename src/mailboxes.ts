import { config } from './config.ts';
import { later, now, q, tx, type Row } from './db.ts';
import { seal, unseal } from './crypto.ts';
import {
  audit, checkProjectId, coldCap, defaultMailbox, isSuppressed, mailboxConfig, mailboxKey, RavenError, resendSendersOf, resolveProject, stopColdFor, unsubscribeContact, applyBounce, type Actor,
} from './core.ts';
import { PROVIDERS, checkMailbox, fetchInbound, isImapAuthError, isResendHost, type Check, type FetchState, type InboundMail, type MailboxConfig } from './mailbox.ts';

/** The database side of mailboxes: connecting them, the replies and bounces read from them, and prospects. The protocol code is in mailbox.ts. */

function fail(msg: string, status = 400): never { throw new RavenError(msg, status); }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normEmail = (e: string) => e.trim().toLowerCase();
const domainOf = (email: string) => email.split('@').pop()!.trim().toLowerCase();
const addrOf = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

// Tests swap these so nothing reaches a mail server.
type Fetcher = typeof fetchInbound;
type Checker = typeof checkMailbox;
let fetcher: Fetcher = fetchInbound;
let checker: Checker = checkMailbox;
export const setFetcher = (f: Fetcher | undefined) => { fetcher = f ?? fetchInbound; };
export const setChecker = (f: Checker | undefined) => { checker = f ?? checkMailbox; };

/** A mailbox as the dashboard and agents see it. The password never leaves the server, not even sealed. */
export function mailboxView(m: Row, project?: Row) {
  const p = project ?? q.get('SELECT default_mailbox_id FROM projects WHERE id = ?', m.project_id);
  return {
    id: m.id, project_id: m.project_id, email: m.email, from_name: m.from_name, reply_to: m.reply_to, provider: m.provider, username: m.username,
    smtp_host: m.smtp_host, smtp_port: m.smtp_port, imap_host: m.imap_host, imap_port: m.imap_port,
    cold: !!m.cold, cold_accepted_by: m.cold_accepted_by, cold_accepted_at: m.cold_accepted_at,
    status: m.status, last_error: m.last_error, last_checked_at: m.last_checked_at, next_cold_at: m.next_cold_at,
    is_default: p?.default_mailbox_id === m.id,
    cold_limit: m.cold ? {
      sent_24h: Number(q.get(`SELECT COUNT(*) AS n FROM messages WHERE mailbox_id = ? AND channel = 'cold' AND is_test = 0 AND sent_at >= ?`, m.id, new Date(Date.now() - 86_400_000).toISOString())!.n),
      cap: coldCap(m.id),
    } : null,
    created_at: m.created_at, updated_at: m.updated_at,
  };
}

export function listMailboxes(actor: Actor, input: { project: string }) {
  const p = resolveProject(actor, input.project);
  return q.all('SELECT * FROM mailboxes WHERE project_id = ? ORDER BY id', p.id).map((m) => mailboxView(m, p));
}

export interface MailboxInput {
  project: string; mailbox_id?: number; provider?: 'google' | 'other'; email?: string; from_name?: string; reply_to?: string; username?: string; password?: string;
  smtp_host?: string; smtp_port?: number; imap_host?: string | null; imap_port?: number | null; cold?: boolean; accept_responsibility?: boolean; make_default?: boolean;
}

/** The mailbox settings the input describes, on top of the saved mailbox when editing. A changed host or username needs the password again. */
function prepare(actor: Actor, input: MailboxInput) {
  const p = resolveProject(actor, input.project);
  const existing = input.mailbox_id ? q.get('SELECT * FROM mailboxes WHERE id = ? AND project_id = ?', input.mailbox_id, p.id) ?? fail(`mailbox ${input.mailbox_id} not found`, 404) : null;
  const provider = input.provider ?? existing?.provider ?? 'other';
  const defaults = provider === 'google' ? PROVIDERS.google : null;
  const email = normEmail(input.email ?? existing?.email ?? '');
  if (!EMAIL_RE.test(email)) fail('give the mailbox address (email)');
  const smtp_host = (input.smtp_host ?? (existing ? existing.smtp_host : defaults?.smtp_host) ?? '').trim().toLowerCase();
  if (!smtp_host) fail('give the SMTP host');
  const smtp_port = input.smtp_port ?? (existing ? existing.smtp_port : defaults?.smtp_port) ?? 465;
  const imapHostRaw = input.imap_host !== undefined ? input.imap_host : existing ? existing.imap_host : defaults?.imap_host ?? null;
  const imap_host = imapHostRaw ? imapHostRaw.trim().toLowerCase() : null;
  const imap_port = imap_host ? input.imap_port ?? (existing ? existing.imap_port : defaults?.imap_port) ?? 993 : null;
  const username = (input.username ?? existing?.username ?? email).trim();
  const changed = !!existing && (smtp_host !== existing.smtp_host.toLowerCase() || (imap_host ?? null) !== (existing.imap_host?.toLowerCase() ?? null) || username !== existing.username);
  // The saved password is only ever used for the saved servers and login. Pointing it elsewhere needs it typed again.
  let password = input.password || '';
  if (!password) {
    if (!existing) fail('give the mailbox password (for Gmail, a 16-character app password)');
    if (changed) fail('the host or username changed, so enter the password again');
    password = unseal(existing.password) ?? fail('the saved password cannot be read (did RAVEN_SECRET change?); enter it again');
  }
  const cold = input.cold ?? !!existing?.cold;
  const f = { provider, email, from_name: input.from_name ?? existing?.from_name ?? '', reply_to: input.reply_to ? normEmail(input.reply_to) : input.reply_to === '' ? '' : existing?.reply_to ?? '', username, smtp_host, smtp_port, imap_host, imap_port, cold };
  if (f.reply_to && !EMAIL_RE.test(f.reply_to)) fail('invalid reply_to');
  const cfg: MailboxConfig = { email, username, password, smtpHost: smtp_host, smtpPort: smtp_port, imapHost: imap_host, imapPort: imap_port };
  return { p, existing, f, cfg, password, changed, imapChanged: !!existing && ((imap_host ?? null) !== (existing.imap_host?.toLowerCase() ?? null) || username !== existing.username) };
}

/** Cold email on the same domain as normal email puts the normal email's reputation at risk. */
function domainCheck(p: Row, email: string, cold: boolean, mailboxId?: number): Check | null {
  if (!cold) return null;
  const d = domainOf(email);
  // A default mailbox sends the normal email, even when it is this same mailbox.
  const dm = defaultMailbox(p);
  const normal = [...(dm ? [dm.email as string] : []), ...resendSendersOf(p).map((s) => s.from_email), ...q.all('SELECT email FROM mailboxes WHERE project_id = ? AND cold = 0 AND id != ?', p.id, mailboxId ?? 0).map((r) => r.email as string)];
  return normal.some((e) => domainOf(e) === d)
    ? { key: 'domain', label: 'Separate domain', level: 'warn', detail: `${d} also sends this company's normal email. Cold email can hurt a domain's reputation: use a separate domain for it.` }
    : { key: 'domain', label: 'Separate domain', level: 'ok', detail: `${d} is not used for normal email.` };
}

const badOf = (checks: Check[]) => checks.find((c) => (c.key === 'smtp' || c.key === 'imap') && c.level === 'bad');

export async function testMailbox(actor: Actor, input: MailboxInput) {
  const { p, existing, f, cfg, changed } = prepare(actor, input);
  const checks = await checker(cfg, { sendTest: true });
  const dc = domainCheck(p, f.email, f.cold, existing?.id);
  if (dc) checks.push(dc);
  const ok = !checks.some((c) => c.level === 'bad');
  // A passing test of the saved settings is what brings a mailbox back after its login failed.
  if (existing && !changed && !input.password && !badOf(checks) && existing.status === 'error') q.run(`UPDATE mailboxes SET status = 'ok', last_error = NULL, updated_at = ? WHERE id = ?`, now(), existing.id);
  return { ok, checks };
}

export async function connectMailbox(actor: Actor, input: MailboxInput) {
  const { p, existing, f, cfg, imapChanged, password } = prepare(actor, input);
  if (f.cold) {
    if (!f.imap_host) fail('cold email needs IMAP, so Raven can see replies and bounces and stop the sequence for people who answer');
    if (f.reply_to && f.reply_to !== f.email) fail('a cold email mailbox cannot use another reply-to address: replies would go where Raven cannot see them, and the sequence would not stop');
    if (isResendHost(f.smtp_host)) fail('cold email cannot go through Resend');
    if (!existing?.cold && !input.accept_responsibility) fail('to use a mailbox for cold email, confirm you are responsible for who you write to (accept_responsibility)');
  }
  const checks = await checker(cfg, { sendTest: false });
  const bad = badOf(checks);
  if (bad) fail(`${bad.label}: ${bad.detail}`);
  const t = now();
  let id: number;
  if (existing) {
    id = existing.id;
    const coldNow = f.cold && !existing.cold;
    q.run(`UPDATE mailboxes SET email = ?, from_name = ?, reply_to = ?, provider = ?, username = ?, password = ?, smtp_host = ?, smtp_port = ?, imap_host = ?, imap_port = ?, cold = ?,
      cold_accepted_by = ?, cold_accepted_at = ?, status = 'ok', last_error = NULL, updated_at = ? WHERE id = ?`,
      f.email, f.from_name, f.reply_to, f.provider, f.username, seal(password), f.smtp_host, f.smtp_port, f.imap_host, f.imap_port, f.cold,
      coldNow ? actor.name : existing.cold_accepted_by, coldNow ? t : existing.cold_accepted_at, t, id);
    if (imapChanged || !f.imap_host) q.run('UPDATE mailboxes SET imap_uidvalidity = NULL, imap_last_uid = NULL, last_checked_at = NULL WHERE id = ?', id);
  } else {
    if (q.get('SELECT 1 FROM mailboxes WHERE project_id = ? AND email = ?', p.id, f.email)) fail(`${f.email} is already connected to this company; edit it instead`);
    id = q.run(`INSERT INTO mailboxes (project_id, email, from_name, reply_to, provider, username, password, smtp_host, smtp_port, imap_host, imap_port, cold, cold_accepted_by, cold_accepted_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
      p.id, f.email, f.from_name, f.reply_to, f.provider, f.username, seal(password), f.smtp_host, f.smtp_port, f.imap_host, f.imap_port, f.cold, f.cold ? actor.name : null, f.cold ? t : null, t, t).id;
  }
  // A company with no Resend account at all has nothing else to send with.
  const first = !existing && !q.get('SELECT 1 FROM mailboxes WHERE project_id = ? AND id != ?', p.id, id) && !p.resend_key && !config.resendApiKey && !defaultMailbox(p);
  if (input.make_default || first) q.run('UPDATE projects SET default_mailbox_id = ? WHERE id = ?', id, p.id);
  const dc = domainCheck(p, f.email, f.cold, id);
  if (dc) checks.push(dc);
  audit(actor, 'connect_mailbox', { project: p.slug, mailbox_id: id, email: f.email, cold: f.cold, cold_accepted_by: f.cold ? existing?.cold_accepted_by ?? actor.name : undefined });
  return { ok: true, mailbox: mailboxView(q.get('SELECT * FROM mailboxes WHERE id = ?', id)!), checks };
}

export function removeMailbox(actor: Actor, input: { mailbox_id: number }) {
  const mb = q.get('SELECT * FROM mailboxes WHERE id = ?', input.mailbox_id) ?? fail('mailbox not found', 404);
  checkProjectId(actor, mb.project_id);
  const p = q.get('SELECT * FROM projects WHERE id = ?', mb.project_id)!;
  const viaDefault = p.default_mailbox_id === mb.id && !p.resend_key && !config.resendApiKey;
  const using = q.get(`SELECT name FROM campaigns WHERE project_id = ? AND status != 'archived' AND (sender = ? ${viaDefault ? 'OR sender IS NULL' : ''}) LIMIT 1`, mb.project_id, mailboxKey(mb.id));
  if (using) fail(`campaign "${using.name}" sends from this mailbox; change or archive it first`);
  q.run(`UPDATE messages SET status = 'failed', error = 'the mailbox was removed' WHERE mailbox_id = ? AND status = 'queued'`, mb.id);
  q.run('UPDATE projects SET default_mailbox_id = NULL WHERE id = ? AND default_mailbox_id = ?', p.id, mb.id);
  q.run('DELETE FROM mailboxes WHERE id = ?', mb.id);
  audit(actor, 'remove_mailbox', { project: p.slug, email: mb.email });
  return { removed: mb.id };
}

export function setDefaultConnection(actor: Actor, input: { project: string; mailbox_id: number | null }) {
  const p = resolveProject(actor, input.project);
  if (input.mailbox_id !== null) q.get('SELECT 1 FROM mailboxes WHERE id = ? AND project_id = ?', input.mailbox_id, p.id) ?? fail('mailbox not found', 404);
  q.run('UPDATE projects SET default_mailbox_id = ? WHERE id = ?', input.mailbox_id, p.id);
  audit(actor, 'set_default_connection', { project: p.slug, mailbox_id: input.mailbox_id });
  return { project: p.slug, default_connection: input.mailbox_id === null ? 'resend' : 'smtp', default_mailbox_id: input.mailbox_id };
}

// ---------- prospects ----------

export interface ProspectRow { email: string; name?: string; country?: string; vars?: Record<string, unknown>; tags?: string[] }

/** Imports people who did not sign up. Never touches a subscriber, and never changes anyone's status. */
export function importProspects(actor: Actor, input: { project: string; source: string; rows: ProspectRow[]; dry_run?: boolean }) {
  const p = resolveProject(actor, input.project);
  const source = input.source.trim();
  if (!source) fail('source is required: say where these addresses came from');
  const out = { ready: 0, imported: 0, already_subscribers: 0, already_prospects: 0, blocked: 0, duplicates: 0, invalid_count: 0 };
  const invalid: { row: number; email: string; reason: string }[] = [];
  const seen = new Set<string>();
  const normTag = (t: string) => t.trim().toLowerCase();
  const run = () => input.rows.forEach((r, i) => {
    const email = normEmail(String(r.email ?? ''));
    const bad = (reason: string) => { out.invalid_count++; if (invalid.length < 50) invalid.push({ row: i + 1, email: String(r.email ?? ''), reason }); };
    if (!EMAIL_RE.test(email) || email.length > 254) return bad('not a valid email address');
    if (seen.has(email)) { out.duplicates++; return; }
    seen.add(email);
    const have = q.get('SELECT * FROM contacts WHERE project_id = ? AND email = ?', p.id, email);
    if (!have && isSuppressed(p.id, email)) out.blocked++; // opted out earlier, then deleted
    else if (!have) {
      out.ready++;
      if (input.dry_run) return;
      const t = now();
      q.run(`INSERT INTO contacts (project_id, email, name, vars, tags, status, kind, source, country, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'subscribed', 'prospect', ?, ?, ?, ?)`,
        p.id, email, r.name ?? '', JSON.stringify(r.vars ?? {}), JSON.stringify([...new Set((r.tags ?? []).map(normTag).filter(Boolean))]), source, r.country ?? '', t, t);
      out.imported++;
    } else if (have.status !== 'subscribed') out.blocked++; // opted out, bounced or complained: never mailed again
    else if (have.kind === 'subscriber') out.already_subscribers++;
    else {
      out.already_prospects++;
      if (input.dry_run) return;
      const vars = { ...JSON.parse(have.vars || '{}'), ...(r.vars ?? {}) };
      for (const [k, v] of Object.entries(vars)) if (v === null) delete (vars as any)[k];
      const tags = [...new Set([...JSON.parse(have.tags || '[]'), ...(r.tags ?? []).map(normTag)].filter(Boolean))];
      q.run('UPDATE contacts SET name = ?, vars = ?, tags = ?, country = ?, updated_at = ? WHERE id = ?', r.name || have.name, JSON.stringify(vars), JSON.stringify(tags), r.country || have.country, now(), have.id);
    }
  });
  if (input.dry_run) run(); else tx(run);
  audit(actor, 'import_prospects', { project: p.slug, source, dry_run: !!input.dry_run, rows: input.rows.length, imported: out.imported });
  const { ready, imported, invalid_count, ...counts } = out;
  return { ...(input.dry_run ? { ready } : { imported }), ...counts, invalid, invalid_count };
}

// ---------- replies ----------

export function listReplies(actor: Actor, input: { project: string; status?: string; campaign_id?: number; limit?: number; offset?: number }) {
  const p = resolveProject(actor, input.project);
  const where = ['r.project_id = ?'];
  const params: unknown[] = [p.id];
  if (input.status) { where.push('r.status = ?'); params.push(input.status); }
  if (input.campaign_id) { where.push('r.campaign_id = ?'); params.push(input.campaign_id); }
  const total = q.get(`SELECT COUNT(*) AS n FROM replies r WHERE ${where.join(' AND ')}`, ...params)!.n;
  const new_count = q.get(`SELECT COUNT(*) AS n FROM replies WHERE project_id = ? AND status = 'new' AND kind = 'reply'`, p.id)!.n;
  const replies = q.all(`SELECT r.id, r.mailbox_id, r.contact_id, r.message_id, r.campaign_id, r.kind, r.from_email, r.subject, r.text, r.status, r.received_at, r.created_at,
      c.email AS contact_email, c.name AS contact_name, g.name AS campaign
    FROM replies r JOIN contacts c ON c.id = r.contact_id LEFT JOIN campaigns g ON g.id = r.campaign_id
    WHERE ${where.join(' AND ')} ORDER BY r.received_at DESC, r.id DESC LIMIT ? OFFSET ?`, ...params, input.limit ?? 50, input.offset ?? 0);
  return { total, new_count, replies };
}

export function markReply(actor: Actor, input: { reply_id: number; status: 'new' | 'interested' | 'not_interested' | 'blocked' }) {
  const r = q.get('SELECT * FROM replies WHERE id = ?', input.reply_id) ?? fail('reply not found', 404);
  checkProjectId(actor, r.project_id);
  q.run('UPDATE replies SET status = ? WHERE id = ?', input.status, r.id);
  if (input.status === 'blocked') unsubscribeContact(r.contact_id);
  audit(actor, 'mark_reply', { id: r.id, status: input.status });
  return q.get('SELECT id, status, contact_id, campaign_id FROM replies WHERE id = ?', r.id);
}

/** "unsubscribe", "stop", "remove me": the whole first line, with an optional please and any punctuation. */
const OPT_OUT = /^\W*(?:please[\s,]+)?(?:unsubscribe(?:\s+me)?|stop|remove\s+me)(?:[\s,]+please)?\W*$/i;
export const wantsOptOut = (text: string) => OPT_OUT.test(text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '');

const wrapId = (id: string) => (id.startsWith('<') ? id : `<${id}>`);

/** One mail read from a mailbox's inbox: a bounce, a reply or an out-of-office note. Safe to run twice for the same mail. */
export function processInbound(mb: Row, mail: InboundMail) {
  if (mail.kind === 'bounce' && mail.bounce) {
    const b = mail.bounce;
    let m = b.originalMessageId ? q.get('SELECT * FROM messages WHERE mailbox_id = ? AND rfc_message_id = ?', mb.id, wrapId(b.originalMessageId)) : undefined;
    if (!m && b.recipient) m = q.get('SELECT * FROM messages WHERE mailbox_id = ? AND to_email = ? AND sent_at >= ? ORDER BY sent_at DESC, id DESC LIMIT 1', mb.id, normEmail(b.recipient), later(-7 * 1440));
    if (!m || m.status === 'complained' || (m.status === 'bounced' && !b.permanent)) return;
    applyBounce(m, { status: 'bounced', reason: b.reason || b.status || 'bounced', suppress: b.permanent, clearDelivered: true });
    return;
  }
  if (mail.kind !== 'reply' && mail.kind !== 'auto_reply') return;
  const refs = mail.refs.map(wrapId);
  const from = addrOf(mail.from);
  let m = refs.length ? q.get(`SELECT * FROM messages WHERE mailbox_id = ? AND rfc_message_id IN (${refs.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, mb.id, ...refs) : undefined;
  if (!m) m = q.get('SELECT * FROM messages WHERE mailbox_id = ? AND to_email = ? AND sent_at IS NOT NULL AND is_test = 0 ORDER BY id DESC LIMIT 1', mb.id, from);
  if (!m || !m.contact_id || m.is_test) return;
  const contact = q.get('SELECT * FROM contacts WHERE id = ?', m.contact_id);
  if (!contact) return;
  const rfcId = mail.messageId ?? `<no-id.${mb.id}.${mail.uid}>`;
  const text = mail.text.slice(0, 20_000);
  const ins = q.run(`INSERT INTO replies (project_id, mailbox_id, contact_id, message_id, campaign_id, kind, from_email, subject, text, status, rfc_message_id, received_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?) ON CONFLICT(mailbox_id, rfc_message_id) DO NOTHING`,
    m.project_id, mb.id, contact.id, m.id, m.campaign_id, mail.kind, from, mail.subject, text, rfcId, mail.date, now());
  if (!ins.changes) return;
  if (mail.kind === 'auto_reply') {
    // Out of office: not an answer. Give them time before the next email.
    const at = later(5 * 1440);
    q.run(`UPDATE enrollments SET next_run_at = ?, updated_at = ? WHERE contact_id = ? AND status = 'active' AND next_run_at < ? AND campaign_id IN (SELECT id FROM campaigns WHERE channel = 'cold')`, at, now(), contact.id, at);
    return;
  }
  q.run('UPDATE messages SET replied_at = COALESCE(replied_at, ?) WHERE id = ?', now(), m.id);
  q.run('INSERT INTO events (project_id, contact_id, name, data, created_at) VALUES (?, ?, ?, ?, ?)', m.project_id, contact.id, 'raven.replied', JSON.stringify({ campaign_id: m.campaign_id, message_id: m.id, reply_id: ins.id }), now());
  stopColdFor(contact.id, 'replied');
  if (wantsOptOut(text)) {
    unsubscribeContact(contact.id);
    q.run(`UPDATE replies SET status = 'blocked' WHERE id = ?`, ins.id);
  }
}

// ---------- polling ----------

const cleanError = (e: any, password: string) => {
  let msg = String(e?.responseText || e?.message || e);
  if (password) msg = msg.split(password).join('***');
  return msg.slice(0, 300);
};

async function pollOne(mb: Row) {
  if (!config.live) return; // log mode never opens an IMAP connection
  const cfg = mailboxConfig(mb);
  if (!cfg) {
    q.run(`UPDATE mailboxes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`, 'the saved password cannot be read (did RAVEN_SECRET change?); connect the mailbox again', now(), mb.id);
    return;
  }
  const started = now();
  const since = later(-90 * 1440);
  const state: FetchState = { uidValidity: mb.imap_uidvalidity, lastUid: mb.imap_last_uid, since: mb.last_checked_at };
  const wanted = (h: { from: string; refs: string[]; maybeBounce: boolean }) =>
    h.maybeBounce
    || h.refs.some((r) => !!q.get('SELECT 1 FROM messages WHERE mailbox_id = ? AND rfc_message_id = ?', mb.id, wrapId(r)))
    || !!q.get('SELECT 1 FROM messages WHERE mailbox_id = ? AND to_email = ? AND created_at >= ?', mb.id, addrOf(h.from), since);
  try {
    const r = await fetcher(cfg, state, wanted);
    for (const mail of r.mails) {
      try { processInbound(mb, mail); } catch (e) { console.error('[raven] could not process a mail from mailbox', mb.id, e instanceof Error ? e.message : e); }
    }
    q.run(`UPDATE mailboxes SET imap_uidvalidity = ?, imap_last_uid = ?, last_checked_at = ?, last_error = CASE WHEN last_error LIKE 'IMAP:%' THEN NULL ELSE last_error END WHERE id = ?`, r.uidValidity, r.lastUid, started, mb.id);
  } catch (e: any) {
    const auth = !!e?.authFailed || isImapAuthError(e); // fetchInbound wraps the server's error and sets authFailed
    q.run(`UPDATE mailboxes SET last_error = ?, status = CASE WHEN ? THEN 'error' ELSE status END, updated_at = ? WHERE id = ?`, `IMAP: ${cleanError(e, cfg.password)}`, auth, now(), mb.id);
  }
}

let polling = false;
/** Reads every mailbox's inbox once, one after the other. A failing mailbox is recorded and does not stop the rest. Live mode only. */
export async function pollMailboxes(): Promise<number> {
  if (!config.live || polling) return 0;
  polling = true;
  let n = 0;
  try {
    for (const mb of q.all(`SELECT * FROM mailboxes WHERE imap_host IS NOT NULL AND status = 'ok' ORDER BY id`)) {
      try { await pollOne(mb); n++; } catch (e) { console.error('[raven] mailbox poll failed', mb.id, e instanceof Error ? e.message : e); }
    }
  } finally {
    polling = false;
  }
  return n;
}
