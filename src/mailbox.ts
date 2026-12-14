// Mailbox protocol code: SMTP sending, IMAP reading, inbound parsing, setup checks. No database access.
import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { ConnectionOptions } from 'node:tls';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

export interface MailboxConfig { email: string; username: string; password: string; smtpHost: string; smtpPort: number; imapHost?: string | null; imapPort?: number | null }
export interface SmtpEmail { from: string; to: string; replyTo?: string; subject: string; html: string; text: string; headers: Record<string, string>; attachments: { filename: string; content: string }[]; rfcMessageId: string; inReplyTo?: string | null }
export type SmtpResult = { ok: true; providerId: string }
  | { ok: false; retry: boolean; error: string; mailboxDown?: boolean; bounced?: boolean };
export interface Check { key: 'smtp' | 'imap' | 'spf' | 'dkim' | 'dmarc' | 'domain'; label: string; level: 'ok' | 'warn' | 'bad'; detail: string }
export interface InboundMail { uid: number; messageId: string | null; from: string; subject: string; date: string; refs: string[]; kind: 'reply' | 'auto_reply' | 'bounce' | 'other'; text: string; bounce?: { permanent: boolean; status: string; reason: string; originalMessageId: string | null; recipient: string | null } }
export interface FetchState { uidValidity: string | null; lastUid: number | null; since: string | null }

export const PROVIDERS = { google: { smtp_host: 'smtp.gmail.com', smtp_port: 465, imap_host: 'imap.gmail.com', imap_port: 993 } };
export const isResendHost = (host: string) => {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  return h === 'resend.com' || h.endsWith('.resend.com');
};

const CONNECT_MS = 15_000;
const SOCKET_MS = 30_000;
const MAX_BODY = 5 * 1024 * 1024;
const MAX_PER_FETCH = 200;

// Tests trust their own self-signed certificate here; production never sets it.
let testTls: ConnectionOptions | undefined;
export const setTestTls = (o: ConnectionOptions | undefined) => { testTls = o; };

const clean = (cfg: MailboxConfig, s: unknown) => {
  let t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (cfg.password) t = t.split(cfg.password).join('***');
  return t.length > 300 ? t.slice(0, 297) + '...' : t;
};
const BLOCK_HINT = 'your hosting company may block outgoing SMTP ports; try port 465 or 587';
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

// ---------- SMTP ----------

function smtpTransport(cfg: MailboxConfig, onClient?: (cmd: string) => void) {
  const secure = cfg.smtpPort === 465;
  const noop = () => {};
  return nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure,
    requireTLS: !secure,
    auth: { user: cfg.username, pass: cfg.password },
    connectionTimeout: CONNECT_MS,
    greetingTimeout: CONNECT_MS,
    socketTimeout: SOCKET_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...testTls },
    transactionLog: true,
    // Only used to see when DATA starts: after that a dropped connection means "maybe sent".
    logger: { level: noop, trace: noop, info: noop, warn: noop, error: noop, fatal: noop,
      debug: (d: any, msg: any) => { if (d?.tnx === 'client' && msg === 'DATA') onClient?.('DATA'); } } as any,
  });
}

const CONN_CODES = new Set(['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'EDNS', 'ETLS', 'EPROTOCOL']);
const ENHANCED = /\b[45]\.\d{1,3}\.\d{1,3}\b/;
const NO_SUCH_USER = /user unknown|unknown user|no such (user|recipient|mailbox)|(user|recipient|mailbox|address|account) does(n'?t| not) exist|mailbox not found|not a valid (recipient|mailbox)/i;
/** The address itself is dead. A block by policy or reputation (5.7.x) also refuses the recipient, but says nothing about the address. */
const addressDead = (reply: string) => {
  const code = reply.match(ENHANCED)?.[0];
  return code ? /^5\.1\.(1|2|3|6|10)$/.test(code) || code === '5.2.1' : NO_SUCH_USER.test(reply);
};

function classify(cfg: MailboxConfig, e: any, dataStarted: boolean): SmtpResult {
  const code: string = e?.code || '';
  const rc: number = e?.responseCode || 0;
  const reply = clean(cfg, e?.response || e?.message);
  if (code === 'EAUTH' || code === 'ENOAUTH') {
    const temp = rc >= 400 && rc < 500;
    return { ok: false, retry: true, mailboxDown: !temp, error: `login refused by ${cfg.smtpHost}: ${reply}${/gmail|google/i.test(cfg.smtpHost) ? ' (Google needs the 16-character app password, not the account password)' : ''}` };
  }
  if (rc >= 400 && rc < 500) return { ok: false, retry: true, error: `smtp ${reply}` };
  if (rc >= 500 && rc < 600) {
    const first = e?.command === 'RCPT TO' && e?.rejectedErrors?.[0]?.response ? clean(cfg, e.rejectedErrors[0].response) : reply;
    if (e?.command === 'RCPT TO' && addressDead(first)) return { ok: false, retry: false, bounced: true, error: `recipient does not exist: ${first}` };
    return { ok: false, retry: false, error: `smtp ${reply}` };
  }
  if (CONN_CODES.has(code)) {
    if (dataStarted) return { ok: false, retry: false, error: `connection lost while sending, the email may have been sent: ${clean(cfg, e?.message)}` };
    const hint = ['ETIMEDOUT', 'ESOCKET', 'ECONNECTION'].includes(code) ? ` (${BLOCK_HINT})` : '';
    return { ok: false, retry: true, error: `could not reach ${cfg.smtpHost}:${cfg.smtpPort}: ${clean(cfg, e?.message)}${hint}` };
  }
  return { ok: false, retry: false, error: clean(cfg, e?.message || e) };
}

export async function sendSmtp(cfg: MailboxConfig, mail: SmtpEmail): Promise<SmtpResult> {
  let dataStarted = false;
  const tr = smtpTransport(cfg, () => { dataStarted = true; });
  try {
    const info = await tr.sendMail({
      envelope: { from: cfg.email, to: [mail.to] },
      from: mail.from,
      to: mail.to,
      replyTo: mail.replyTo || undefined,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      headers: mail.headers,
      messageId: mail.rfcMessageId,
      inReplyTo: mail.inReplyTo || undefined,
      references: mail.inReplyTo || undefined,
      attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content, encoding: 'base64' })),
    });
    if (info.rejected?.length && !info.accepted?.length) return { ok: false, retry: false, error: 'recipient rejected' };
    return { ok: true, providerId: String(info.messageId || mail.rfcMessageId) };
  } catch (e: any) {
    return classify(cfg, e, dataStarted);
  } finally {
    tr.close();
  }
}

// ---------- IMAP ----------

function imapClient(cfg: MailboxConfig) {
  const port = cfg.imapPort || 993;
  const secure = port === 993;
  const c = new ImapFlow({
    host: cfg.imapHost || '',
    port,
    secure,
    ...(secure ? {} : { doSTARTTLS: true }),
    auth: { user: cfg.username, pass: cfg.password },
    logger: false,
    connectionTimeout: CONNECT_MS,
    greetingTimeout: CONNECT_MS,
    socketTimeout: SOCKET_MS,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...testTls },
  });
  c.on('error', () => {}); // surfaced by the failing call; an unhandled 'error' event would crash the process
  return c;
}
const closeImap = async (c: ImapFlow) => { try { await c.logout(); } catch { try { c.close(); } catch { /* already closed */ } } };

function imapError(cfg: MailboxConfig, e: any): string {
  if (e?.authenticationFailed || /auth|login|credentials/i.test(`${e?.code} ${e?.response}`)) {
    return `login refused by ${cfg.imapHost}${/gmail|google/i.test(cfg.imapHost || '') ? ' (Google needs the 16-character app password, and IMAP must be switched on in Gmail settings)' : ''}: ${clean(cfg, e?.responseText || e?.message)}`;
  }
  return `${clean(cfg, e?.responseText || e?.message || e)} (${cfg.imapHost}:${cfg.imapPort || 993}). Check the IMAP server and port; the usual port is 993.`;
}
export const isImapAuthError = (e: any) => !!(e?.authenticationFailed || /auth|login|credentials/i.test(`${e?.code} ${e?.response}`));

const headerMap = (raw: Buffer | undefined) => {
  const out = new Map<string, string>();
  const text = (raw?.toString('utf8') || '').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).toLowerCase(); out.set(k, (out.get(k) ? out.get(k) + ' ' : '') + line.slice(i + 1).trim()); }
  }
  return out;
};
const idsIn = (s: string) => s.match(/<[^<>\s]+>/g) || [];
const addrIn = (s: string) => (s.match(/[^\s<>"',;:]+@[^\s<>"',;:]+/)?.[0] || s).toLowerCase().replace(/[.]+$/, '');

export async function fetchInbound(cfg: MailboxConfig, state: FetchState, wanted: (h: { from: string; refs: string[]; maybeBounce: boolean }) => boolean): Promise<{ mails: InboundMail[]; uidValidity: string; lastUid: number }> {
  const c = imapClient(cfg);
  try {
    await c.connect();
    const lock = await c.getMailboxLock('INBOX', { readOnly: true });
    try {
      const mb: any = c.mailbox;
      const uidValidity = String(mb.uidValidity);
      const current = Math.max(0, Number(mb.uidNext) - 1);
      if (state.lastUid == null) return { mails: [], uidValidity, lastUid: current };
      const changed = state.uidValidity != null && state.uidValidity !== uidValidity;
      let uids: number[] = [];
      if (changed) {
        if (state.since) uids = ((await c.search({ since: new Date(state.since) }, { uid: true })) || []) as number[];
      } else if (current > state.lastUid) {
        uids = ((await c.search({ uid: `${state.lastUid + 1}:*` }, { uid: true })) || []) as number[];
        uids = uids.filter((u) => u > state.lastUid!);
      }
      uids.sort((a, b) => a - b);
      const batch = uids.slice(0, MAX_PER_FETCH);
      const more = uids.length > batch.length;
      const heads: { uid: number; size: number; from: string; refs: string[]; maybeBounce: boolean }[] = [];
      if (batch.length) {
        for await (const m of c.fetch(batch.join(','), { uid: true, size: true, headers: ['from', 'in-reply-to', 'references', 'content-type', 'auto-submitted'] }, { uid: true })) {
          const h = headerMap(m.headers);
          const from = addrIn(h.get('from') || '');
          const ct = (h.get('content-type') || '').toLowerCase();
          heads.push({
            uid: m.uid, size: m.size || 0, from,
            refs: [...new Set([...idsIn(h.get('in-reply-to') || ''), ...idsIn(h.get('references') || '')])],
            maybeBounce: /^(mailer-daemon|postmaster)@/.test(from) || ct.includes('multipart/report') || ct.includes('delivery-status'),
          });
        }
      }
      const mails: InboundMail[] = [];
      for (const h of heads.sort((a, b) => a.uid - b.uid)) {
        if (!wanted({ from: h.from, refs: h.refs, maybeBounce: h.maybeBounce })) continue;
        const full = await c.fetchOne(String(h.uid), { uid: true, source: { maxLength: MAX_BODY } }, { uid: true });
        if (!full || !full.source) continue;
        try { mails.push(await parseInbound(h.uid, full.source)); } catch { /* unreadable mail: skip, never block the rest */ }
      }
      const top = batch.length ? batch[batch.length - 1] : 0;
      const lastUid = more ? top : Math.max(current, top, changed ? 0 : state.lastUid);
      return { mails, uidValidity, lastUid };
    } finally { lock.release(); }
  } catch (e: any) {
    const err: any = new Error(imapError(cfg, e));
    err.authFailed = isImapAuthError(e);
    throw err;
  } finally {
    await closeImap(c);
  }
}

// ---------- inbound parsing ----------

const REPLY_PREFIX = /^\s*(re|aw|sv|vs|antw|odp|res|rv|r[ée]p|ref|השב|תשובה)(\[\d+\])?\s*:/i;
const QUOTE_START = [
  /^on .{3,200}wrote:?\s*$/i, /^le .{3,200}a [ée]crit\s*:?\s*$/i, /^am .{3,200}schrieb.*:?\s*$/i, /^el .{3,200}escribi[óo]:?\s*$/i,
  /^-{2,}\s*(original message|forwarded message|ursprüngliche nachricht|message d'origine)/i, /^_{8,}\s*$/, /^-{8,}\s*$/,
  /^בתאריך .{3,200}(כתב|כתבה|כתב\/ה):?\s*$/, /^from:\s.+@/i,
];
function cutQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    // "On Mon, ... <a@b>" wrapped over two lines before "wrote:"
    const two = l + ' ' + (lines[i + 1] || '').trim();
    if (l.startsWith('>')) break;
    if (QUOTE_START.some((r) => r.test(l)) || (/^(on|le|am|el)\s/i.test(l) && QUOTE_START.some((r) => r.test(two)))) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim().slice(0, 20_000);
}

const unfold = (s: string) => s.replace(/\r?\n[ \t]+/g, ' ');
const dsnField = (s: string, name: string) => unfold(s).match(new RegExp(`^${name}:[ \\t]*(.+)$`, 'im'))?.[1].trim() || '';

export async function parseInbound(uid: number, source: Buffer): Promise<InboundMail> {
  const p = await simpleParser(source);
  const hdr = (k: string) => {
    const v: any = p.headers.get(k);
    return typeof v === 'string' ? v : v == null ? '' : (v.text ?? v.value ?? String(v));
  };
  const from = (p.from?.value?.[0]?.address || '').toLowerCase();
  const subject = (p.subject || '').trim();
  const refs = [...new Set([...idsIn(String(p.inReplyTo || '')), ...(Array.isArray(p.references) ? p.references : p.references ? [p.references] : []).flatMap((r) => idsIn(r))])];
  const base = { uid, messageId: p.messageId || null, from, subject, date: (p.date && !isNaN(p.date.getTime()) ? p.date : new Date()).toISOString(), refs };
  const text = cutQuoted(p.text || '');

  const ct = hdr('content-type').toLowerCase();
  const isReport = ct.includes('multipart/report'); // mailparser drops the report-type parameter from this header
  const daemon = /^(mailer-daemon|postmaster)@/.test(from);
  if (isReport || daemon) {
    const atts = p.attachments || [];
    // mailparser folds message/delivery-status into the text part rather than listing it as an attachment
    const dsn = atts.find((a) => /delivery-status/i.test(a.contentType))?.content?.toString('utf8') || p.text || '';
    const orig = atts.find((a) => /rfc822/i.test(a.contentType))?.content?.toString('utf8') || '';
    const body = p.text || '';
    const status = dsnField(dsn, 'Status') || body.match(/\b[245]\.\d{1,3}\.\d{1,3}\b/)?.[0] || '';
    const actions = [...unfold(dsn).matchAll(/^Action:[ \t]*(\w+)/gim)].map((m) => m[1].toLowerCase());
    const failed = isReport ? actions.includes('failed') : !!status.startsWith('5');
    if (failed || (!isReport && /^5\.\d/.test(status))) {
      const diag = dsnField(dsn, 'Diagnostic-Code').replace(/^\w+;\s*/, '');
      const rcpt = dsnField(dsn, 'Final-Recipient').replace(/^\w+;\s*/, '') || dsnField(dsn, 'Original-Recipient').replace(/^\w+;\s*/, '')
        || body.match(/<([^<>\s@]+@[^<>\s]+)>/)?.[1] || '';
      const origId = orig.match(/^message-id:[ \t]*(<[^>\s]+>)/im)?.[1] || (isReport ? '' : body.match(/message-id:[ \t]*(<[^>\s]+>)/i)?.[1]) || null;
      return { ...base, kind: 'bounce', text, bounce: {
        // Full mailbox, size, server trouble and policy blocks are 5.x too, but the address is fine.
        permanent: status.startsWith('5') ? !/^5\.(2\.[23]|3\.\d+|7\.\d+)$/.test(status) : !status && /^5\d\d\b/.test(diag),
        status, reason: (diag || text.split('\n').find((l) => l.trim()) || 'delivery failed').replace(/\s+/g, ' ').slice(0, 300),
        originalMessageId: origId, recipient: rcpt ? addrIn(rcpt) : null,
      } };
    }
    return { ...base, kind: 'other', text };
  }

  const auto = hdr('auto-submitted').trim().toLowerCase();
  if ((auto && auto !== 'no') || p.headers.has('x-autoreply') || p.headers.has('x-autorespond') || /auto_?reply/i.test(hdr('precedence'))) {
    return { ...base, kind: 'auto_reply', text };
  }
  return { ...base, kind: refs.length || REPLY_PREFIX.test(subject) ? 'reply' : 'other', text };
}

// ---------- setup checks ----------

const txt = async (name: string) => {
  try { return (await resolveTxt(name)).map((r) => r.join('')); } catch { return []; }
};

export async function checkMailbox(cfg: MailboxConfig, opts: { sendTest: boolean }): Promise<Check[]> {
  const checks: Check[] = [];
  const tr = smtpTransport(cfg);
  try {
    await tr.verify();
    checks.push({ key: 'smtp', label: 'Sending (SMTP)', level: 'ok', detail: `Logged in to ${cfg.smtpHost}:${cfg.smtpPort}.` });
  } catch (e: any) {
    const r = classify(cfg, e, false);
    checks.push({ key: 'smtp', label: 'Sending (SMTP)', level: 'bad', detail: r.ok ? 'failed' : r.error });
    return checks;
  } finally { tr.close(); }

  const hasImap = !!cfg.imapHost;
  if (hasImap) {
    const c = imapClient(cfg);
    try {
      await c.connect();
      checks.push({ key: 'imap', label: 'Reading replies (IMAP)', level: 'ok', detail: `Logged in to ${cfg.imapHost}:${cfg.imapPort || 993}.` });
    } catch (e: any) {
      checks.push({ key: 'imap', label: 'Reading replies (IMAP)', level: 'bad', detail: imapError(cfg, e) });
    } finally { await closeImap(c); }
  } else {
    checks.push({ key: 'imap', label: 'Reading replies (IMAP)', level: 'warn', detail: 'No IMAP set, so replies and bounces cannot be read.' });
  }

  const domain = domainOf(cfg.email);
  const spf = (await txt(domain)).filter((t) => /^v=spf1\b/i.test(t));
  checks.push(spf.length
    ? { key: 'spf', label: 'SPF', level: 'ok', detail: spf[0].slice(0, 200) }
    : { key: 'spf', label: 'SPF', level: 'warn', detail: `No SPF record found for ${domain}.` });
  const dmarc = (await txt(`_dmarc.${domain}`)).filter((t) => /^v=DMARC1\b/i.test(t));
  checks.push(dmarc.length
    ? { key: 'dmarc', label: 'DMARC', level: 'ok', detail: dmarc[0].slice(0, 200) }
    : { key: 'dmarc', label: 'DMARC', level: 'warn', detail: `No DMARC record found for ${domain}.` });

  let dkim: Check = { key: 'dkim', label: 'DKIM', level: 'warn', detail: 'Could not be checked.' };
  if (opts.sendTest) {
    const r = await selfTest(cfg, hasImap && checks.find((x) => x.key === 'imap')?.level === 'ok');
    if (r.error) checks.push({ key: 'smtp', label: 'Test email', level: 'bad', detail: r.error });
    if (r.dkim) dkim = r.dkim;
  }
  checks.push(dkim);
  return checks;
}

async function selfTest(cfg: MailboxConfig, imap: boolean): Promise<{ error?: string; dkim?: Check }> {
  const id = `<raven-test.${randomBytes(8).toString('hex')}@${domainOf(cfg.email)}>`;
  const sent = await sendSmtp(cfg, { from: cfg.email, to: cfg.email, subject: 'Raven mailbox test', text: 'This is a test from Raven. You can delete it.', html: '<p>This is a test from Raven. You can delete it.</p>', headers: {}, attachments: [], rfcMessageId: id });
  if (!sent.ok) return { error: `could not send the test email: ${sent.error}` };
  if (!imap) return {};
  const c = imapClient(cfg);
  try {
    await c.connect();
    const folders = ['INBOX'];
    try { const all = (await c.list()).find((m) => m.specialUse === '\\All'); if (all) folders.push(all.path); } catch { /* optional */ }
    const end = Date.now() + 40_000;
    while (Date.now() < end) {
      for (const f of folders) {
        const lock = await c.getMailboxLock(f, { readOnly: true });
        try {
          const found = (await c.search({ header: { 'message-id': id } }, { uid: true })) || [];
          if (found.length) {
            const m = await c.fetchOne(String(found[0]), { uid: true, headers: ['authentication-results', 'dkim-signature'] }, { uid: true });
            return { dkim: dkimCheck(m && m.headers) };
          }
        } finally { lock.release(); }
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  } catch { /* the DKIM check stays "could not be checked" */ } finally { await closeImap(c); }
  return {};
}

function dkimCheck(raw: Buffer | undefined | false): Check {
  const h = headerMap(raw || undefined);
  const ar = h.get('authentication-results') || '';
  const pass = /dkim=pass/i.test(ar), fail = /dkim=(fail|permerror)/i.test(ar);
  if (pass) return { key: 'dkim', label: 'DKIM', level: 'ok', detail: 'Your provider signed the test email and it verified.' };
  if (fail) return { key: 'dkim', label: 'DKIM', level: 'bad', detail: 'The test email was signed but the signature did not verify.' };
  if (h.has('dkim-signature')) return { key: 'dkim', label: 'DKIM', level: 'ok', detail: 'Your provider signed the test email.' };
  return { key: 'dkim', label: 'DKIM', level: 'warn', detail: 'The test email was not signed. Turn on DKIM at your email provider.' };
}
