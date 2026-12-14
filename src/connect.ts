import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { q, tx, type Row } from './db.ts';
import { seal, unseal } from './crypto.ts';
import { audit, defaultMailbox, RavenError, resendSendersOf, resolveProject, type Actor } from './core.ts';
import { mailboxView } from './mailboxes.ts';
import * as resend from './resend.ts';

/**
 * Connecting a company's email: its own Resend key, its sending domains (DNS records) and its delivery webhook.
 * A company without its own key uses the server's RESEND_API_KEY. Keys are stored encrypted and never returned.
 */

const fail = (msg: string, status = 400): never => { throw new RavenError(msg, status); };
const domainOf = (email: string) => email.split('@').pop()!.trim().toLowerCase();

function requireAdmin(actor: Actor) {
  if (actor.projectId !== null || !actor.canSend) fail('only the dashboard or an all-companies key with send rights can do this', 403);
}

function keyOf(p: Row): { key: string; source: 'company' | 'server' | 'none' } {
  if (p.resend_key) return { key: unseal(p.resend_key) ?? fail('the saved Resend key cannot be read (did RAVEN_SECRET change?); connect the email again'), source: 'company' };
  return config.resendApiKey ? { key: config.resendApiKey, source: 'server' } : { key: '', source: 'none' };
}

const webhookUrl = (p: Row) => (p.resend_key ? `${config.baseUrl}/webhooks/resend/${p.slug}` : `${config.baseUrl}/webhooks/resend`);

/** Signing secret for /webhooks/resend/<slug>. */
export function webhookSecretFor(slug: string): { projectId: number; secret: string } | null {
  const p = q.get('SELECT id, webhook_secret FROM projects WHERE slug = ?', slug);
  const secret = p?.webhook_secret ? unseal(p.webhook_secret) : null;
  return p && secret ? { projectId: p.id, secret } : null;
}

/**
 * Can this domain send? Resend says partially_verified / partially_failed when something besides sending is missing
 * (the tracking or receiving record), or when one of two fallback SPF CNAMEs is, so look at the sending records.
 */
export function domainReady(d: { status: string; records?: resend.DnsRecord[] }): boolean {
  if (d.status === 'verified') return true;
  if (!d.status.startsWith('partially_')) return false;
  const ok = (r: resend.DnsRecord) => r.status === 'verified';
  const dkim = (d.records ?? []).filter((r) => r.record === 'DKIM');
  const spf = (d.records ?? []).filter((r) => r.record === 'SPF');
  return dkim.length > 0 && dkim.every(ok) && spf.length > 0 && (spf.every((r) => r.type === 'CNAME') ? spf.some(ok) : spf.every(ok));
}

/** Best effort: the key may already be revoked, and that must not block disconnecting or deleting. */
async function dropWebhook(p: Row): Promise<string | null> {
  const key = p.resend_key && unseal(p.resend_key);
  if (!p.webhook_id || !key) return null;
  try { await resend.deleteWebhook(key, p.webhook_id); return null; } catch (e: any) {
    return `The old webhook could not be removed from Resend (${e.message}). Delete it there if it still exists.`;
  }
}

export async function connectEmail(actor: Actor, input: { project: string; resend_api_key: string; webhook_secret?: string }) {
  requireAdmin(actor);
  const p = resolveProject(actor, input.project);
  const key = input.resend_api_key.trim();
  const warnings: string[] = [];
  let full = true;
  try { await resend.listDomains(key); } catch (e: any) {
    if (!resend.isSendingOnly(e)) fail(`Resend did not accept this key: ${e.message}`);
    full = false;
  }
  let hook: { id: string | null; secret: string } | null = null;
  if (input.webhook_secret) hook = { id: null, secret: input.webhook_secret.trim() };
  else if (full && resend.canReceiveWebhooks()) {
    try {
      const w = await resend.createWebhook(key, `${config.baseUrl}/webhooks/resend/${p.slug}`);
      hook = { id: w.id, secret: w.signing_secret };
    } catch (e: any) { warnings.push(`The delivery webhook could not be created: ${e.message}`); }
  }
  q.run('UPDATE projects SET resend_key = ?, webhook_id = ?, webhook_secret = ? WHERE id = ?', seal(key), hook?.id ?? null, hook ? seal(hook.secret) : null, p.id);
  const old = await dropWebhook(p);
  if (old) warnings.push(old);
  audit(actor, 'connect_email', { slug: p.slug, webhook: !!hook });
  return { ...(await emailStatus(actor, { project: p.slug })), warnings };
}

export async function disconnectEmail(actor: Actor, input: { project: string }) {
  requireAdmin(actor);
  const p = resolveProject(actor, input.project);
  const warning = await dropWebhook(p);
  q.run('UPDATE projects SET resend_key = NULL, webhook_id = NULL, webhook_secret = NULL WHERE id = ?', p.id);
  audit(actor, 'disconnect_email', { slug: p.slug });
  return { ...(await emailStatus(actor, { project: p.slug })), warnings: warning ? [warning] : [] };
}

export async function emailStatus(actor: Actor, input: { project: string }) {
  const p = resolveProject(actor, input.project);
  // Only Resend senders have domains to verify; a mailbox is checked by connecting it.
  const senders = resendSendersOf(p).map((s) => s.from_email);
  const dm = defaultMailbox(p);
  const mailboxes = q.all('SELECT * FROM mailboxes WHERE project_id = ? ORDER BY id', p.id).map((m) => mailboxView(m, p));
  const names = [...new Set(senders.map(domainOf))];
  const unreadable = !!p.resend_key && unseal(p.resend_key) === null;
  const { key, source } = unreadable ? { key: '', source: 'company' as const } : keyOf(p);
  const steps: string[] = [];
  let access: 'full' | 'sending_only' | 'none' | 'error' = unreadable ? 'error' : 'none';
  let error: string | null = null;
  if (unreadable) steps.push('The saved Resend key cannot be read (did RAVEN_SECRET change?). Nothing is sent until you connect the email again.');
  let domains: { domain: string; senders: string[]; status: string; ready: boolean; open_tracking?: boolean; click_tracking?: boolean; records: resend.DnsRecord[] }[] =
    names.map((domain) => ({ domain, senders: senders.filter((s) => domainOf(s) === domain), status: 'unknown', ready: false, records: [] }));

  if (key) {
    try {
      const known = await resend.listDomains(key);
      access = 'full';
      domains = await Promise.all(domains.map(async (d) => {
        const found = known.find((x) => x.name.toLowerCase() === d.domain);
        if (!found) return { ...d, status: 'not_added' };
        const full = await resend.getDomain(key, found.id);
        return { ...d, status: full.status, ready: domainReady(full), open_tracking: full.open_tracking, click_tracking: full.click_tracking, records: full.records ?? [] };
      }));
    } catch (e: any) {
      if (resend.isSendingOnly(e)) access = 'sending_only';
      else { access = 'error'; error = e.message; }
    }
  }

  const webhook = p.resend_key ? !!p.webhook_secret : !!config.resendWebhookSecret;
  if (source === 'none' && !dm) steps.push('Connect a Resend API key (connect_email), or connect a mailbox in the dashboard.');
  if (error) steps.push(`Resend answered with an error: ${error}`);
  if (access === 'sending_only') steps.push('This key can only send. Check your domains in Resend, or connect a full access key to manage them here.');
  for (const d of domains) {
    if (d.status === 'not_added') steps.push(`Add the domain ${d.domain} (add_domain).`);
    else if (d.ready) {
      const missing = d.records.filter((r) => r.status !== 'verified').map((r) => `${r.record} ${r.type} ${r.name}`);
      if (missing.length) steps.push(`Optional: ${d.domain} can send, but these DNS records are not in place yet: ${missing.join(', ')}.${missing.some((m) => m.startsWith('Tracking')) ? ' Without the Tracking record, opens and clicks may not be counted.' : ''}`);
    } else if (!['verified', 'unknown'].includes(d.status)) steps.push(`Add the DNS records for ${d.domain} at your DNS provider, then check them (verify_domain).`);
  }
  if (source !== 'none' && !webhook && !dm) {
    steps.push(resend.canReceiveWebhooks()
      ? `Delivery stats are off: add a webhook in Resend for ${webhookUrl(p)} and save its signing secret.`
      : 'Delivery stats are off: Resend needs a public https address. Set RAVEN_DOMAIN or RAVEN_BASE_URL, then connect again.');
  }
  if (dm) {
    if (dm.status !== 'ok') steps.push(`The mailbox ${dm.email} is not working${dm.last_error ? ` (${dm.last_error})` : ''}. Nothing is sent from it until it is connected or tested again in the dashboard.`);
    else if (!dm.imap_host) steps.push(`The mailbox ${dm.email} has no IMAP, so Raven cannot see bounces or replies and sent emails are never marked delivered.`);
  }
  if (!config.live) steps.push('Raven is in log mode, so nothing is really sent. Set RAVEN_SEND_MODE=live and restart.');
  const resendReady = source !== 'none' && (access === 'sending_only' || (access === 'full' && domains.every((d) => d.ready)));
  return {
    project: p.slug, send_mode: config.sendMode, key_source: source, key_access: access,
    default_connection: dm ? 'smtp' as const : 'resend' as const,
    can_send: config.live && (dm ? dm.status === 'ok' : resendReady),
    mailboxes,
    webhook: { on: webhook, url: webhookUrl(p) }, domains, next_steps: steps,
  };
}

/** The company's Resend key and one of its sender domains. Only sender domains: a shared Resend account may hold others. */
function domainInput(actor: Actor, input: { project: string; domain?: string }) {
  requireAdmin(actor);
  const p = resolveProject(actor, input.project);
  const names = resendSendersOf(p).map((s) => domainOf(s.from_email));
  if (!names.length) fail('this company sends by SMTP, so it has no Resend domain to set up');
  const domain = (input.domain ?? names[0]!).trim().toLowerCase();
  if (!names.includes(domain)) fail(`no sender of "${p.slug}" uses ${domain} (has: ${[...new Set(names)].join(', ')}); add the sender first`);
  const { key } = keyOf(p);
  if (!key) fail('connect a Resend API key first');
  return { p, key, domain };
}

async function domainCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e: any) {
    if (e instanceof RavenError) throw e;
    return fail(resend.isSendingOnly(e) ? 'this Resend key can only send; connect a full access key to manage domains' : `Resend: ${e.message}`);
  }
}

export async function addDomain(actor: Actor, input: { project: string; domain?: string }) {
  const { p, key, domain } = domainInput(actor, input);
  await domainCall(async () => {
    if (!(await resend.listDomains(key)).some((d) => d.name.toLowerCase() === domain)) await resend.createDomain(key, domain);
  });
  audit(actor, 'add_domain', { slug: p.slug, domain });
  return emailStatus(actor, { project: p.slug });
}

export async function verifyDomain(actor: Actor, input: { project: string; domain?: string }) {
  const { p, key, domain } = domainInput(actor, input);
  await domainCall(async () => {
    const d = (await resend.listDomains(key)).find((x) => x.name.toLowerCase() === domain) ?? fail(`${domain} is not in Resend yet; add it first (add_domain)`);
    if (d.status !== 'verified') await resend.verifyDomain(key, d.id);
  });
  return emailStatus(actor, { project: p.slug });
}

/** Deletes a company and everything in it. `confirm` must repeat the slug. */
export async function deleteProject(actor: Actor, input: { project: string; confirm: string }) {
  requireAdmin(actor);
  const p = resolveProject(actor, input.project);
  if (input.confirm !== p.slug) fail(`to delete "${p.name}" and all its data, pass confirm: "${p.slug}"`);
  const warning = await dropWebhook(p);
  const files = q.all('SELECT id FROM files WHERE project_id = ?', p.id);
  tx(() => {
    // Children before parents. Steps, enrollments, webhook events and API keys go by ON DELETE CASCADE.
    for (const t of ['replies', 'messages', 'events', 'triggers', 'campaigns', 'contacts', 'emails', 'files', 'mailboxes', 'suppressed']) q.run(`DELETE FROM ${t} WHERE project_id = ?`, p.id);
    q.run('DELETE FROM projects WHERE id = ?', p.id);
  });
  for (const f of files) rmSync(join(config.filesDir, String(f.id)), { force: true });
  audit(actor, 'delete_project', { slug: p.slug });
  return { deleted: p.slug, warnings: warning ? [warning] : [] };
}
