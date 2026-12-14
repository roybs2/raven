// Mailbox protocol code against local fake servers (127.0.0.1 only). No network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { SMTPServer } from 'smtp-server';
import { sendSmtp, parseInbound, setTestTls, isResendHost, checkMailbox, type MailboxConfig, type SmtpEmail } from '../src/mailbox.ts';

const dir = mkdtempSync(join(tmpdir(), 'raven-mailbox-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
const key = readFileSync(join(dir, 'k.pem')), cert = readFileSync(join(dir, 'c.pem'));

type Behaviour = { rcpt?: (a: string) => Error | void; data?: 'drop' | '451' | '554'; noStarttls?: boolean; password?: string };
let b: Behaviour = {};
let received: string[] = [];
let server: SMTPServer;
let port = 0;

const mk = (opts: Partial<ConstructorParameters<typeof SMTPServer>[0]> = {}) => new SMTPServer({
  key, cert, authOptional: false, allowInsecureAuth: false, logger: false,
  disabledCommands: b.noStarttls ? ['STARTTLS'] : [],
  onAuth(auth, _s, cb) { auth.password === (b.password ?? 'secret') ? cb(null, { user: auth.username }) : cb(new Error('535 5.7.8 Authentication failed')); },
  onRcptTo(a, _s, cb) { cb(b.rcpt?.(a.address) || undefined); },
  onData(stream, _s, cb) {
    let buf = '';
    stream.on('data', (d) => { buf += d; });
    stream.on('end', () => {
      if (b.data === 'drop') { for (const c of (server as any).connections) c._socket.destroy(); return; }
      if (b.data === '451') return cb(Object.assign(new Error('451 4.3.0 try later'), { responseCode: 451 }));
      if (b.data === '554') return cb(Object.assign(new Error('554 5.7.1 no thanks'), { responseCode: 554 }));
      received.push(buf); cb();
    });
  },
  ...opts,
});

before(async () => {
  setTestTls({ ca: cert });
  server = mk();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.server.address() as any).port;
});
after(() => { setTestTls(undefined); server.close(); });
const reset = (x: Behaviour = {}) => { b = x; received = []; };

const cfg = (o: Partial<MailboxConfig> = {}): MailboxConfig => ({ email: 'me@acme.example', username: 'me', password: 'secret', smtpHost: '127.0.0.1', smtpPort: port, ...o });
const mail = (o: Partial<SmtpEmail> = {}): SmtpEmail => ({ from: 'Me <me@acme.example>', to: 'you@example.com', subject: 'Hello', html: '<p>Hi</p>', text: 'Hi', headers: { 'List-Unsubscribe': '<https://example.com/u/1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }, attachments: [], rfcMessageId: '<raven.abc@acme.example>', ...o });

test('happy send keeps Message-ID, In-Reply-To and List-Unsubscribe', async () => {
  reset();
  const r = await sendSmtp(cfg(), mail({ inReplyTo: '<prev@acme.example>', attachments: [{ filename: 'a.txt', content: Buffer.from('hello').toString('base64') }] }));
  assert.equal(r.ok, true);
  const raw = received[0];
  assert.match(raw, /^Message-ID: <raven\.abc@acme\.example>/mi);
  assert.match(raw, /^In-Reply-To: <prev@acme\.example>/mi);
  assert.match(raw, /^List-Unsubscribe: <https:\/\/example\.com\/u\/1>/mi);
  assert.match(raw, /filename=a\.txt/);
});

test('login refused: retry, mailboxDown, password not leaked', async () => {
  reset();
  const r: any = await sendSmtp(cfg({ password: 'wrong-pass-123' }), mail());
  assert.equal(r.ok, false);
  assert.equal(r.retry, true);
  assert.equal(r.mailboxDown, true);
  assert.ok(!r.error.includes('wrong-pass-123'));
});

test('4xx at the end of DATA: retry', async () => {
  reset({ data: '451' });
  const r: any = await sendSmtp(cfg(), mail());
  assert.deepEqual([r.ok, r.retry], [false, true]);
  assert.equal(received.length, 0);
});

test('5xx at the end of DATA: no retry, not a bounce', async () => {
  reset({ data: '554' });
  const r: any = await sendSmtp(cfg(), mail());
  assert.deepEqual([r.ok, r.retry, !!r.bounced], [false, false, false]);
});

test('4xx on RCPT: retry', async () => {
  reset({ rcpt: () => Object.assign(new Error('450 4.2.1 mailbox busy'), { responseCode: 450 }) });
  const r: any = await sendSmtp(cfg(), mail());
  assert.deepEqual([r.ok, r.retry, !!r.bounced], [false, true, false]);
});

test('5.1.1 on RCPT: bounced, no retry', async () => {
  reset({ rcpt: () => Object.assign(new Error('550 5.1.1 The email account does not exist'), { responseCode: 550 }) });
  const r: any = await sendSmtp(cfg(), mail());
  assert.deepEqual([r.ok, r.retry, r.bounced], [false, false, true]);
});

test('other 5xx on RCPT: no retry, not bounced', async () => {
  reset({ rcpt: () => Object.assign(new Error('554 5.7.1 relay denied'), { responseCode: 554 }) });
  const r: any = await sendSmtp(cfg(), mail());
  assert.deepEqual([r.ok, r.retry, !!r.bounced], [false, false, false]);
});

test('connection dropped after DATA: no retry, may have been sent', async () => {
  reset({ data: 'drop' });
  const r: any = await sendSmtp(cfg(), mail());
  assert.equal(r.ok, false);
  assert.equal(r.retry, false);
  assert.match(r.error, /may have been sent/);
});

test('nothing listening: retry (it never started)', async () => {
  reset();
  const r: any = await sendSmtp(cfg({ smtpPort: 1 }), mail());
  assert.deepEqual([r.ok, r.retry], [false, true]);
});

test('refuses a server without STARTTLS, nothing sent', async () => {
  reset({ noStarttls: true });
  const s = mk({ disabledCommands: ['STARTTLS'], secure: false });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.server.address() as any).port;
  const r: any = await sendSmtp(cfg({ smtpPort: p }), mail());
  s.close();
  assert.equal(r.ok, false);
  assert.equal(received.length, 0);
  const checks = await checkMailbox(cfg({ smtpPort: p }), { sendTest: false }).catch(() => []);
  assert.equal(checks[0]?.level, 'bad');
});

test('untrusted certificate is refused', async () => {
  reset();
  setTestTls(undefined);
  try {
    const r: any = await sendSmtp(cfg(), mail());
    assert.equal(r.ok, false);
    assert.equal(received.length, 0);
  } finally { setTestTls({ ca: cert }); }
});

test('checkMailbox: smtp ok, no imap is a warning, spf/dmarc never bad', async () => {
  reset();
  const checks = await checkMailbox(cfg({ email: 'me@invalid.invalid' }), { sendTest: false });
  const by = Object.fromEntries(checks.map((c) => [c.key, c.level]));
  assert.equal(by.smtp, 'ok');
  assert.equal(by.imap, 'warn');
  assert.notEqual(by.spf, 'bad');
  assert.notEqual(by.dmarc, 'bad');
  assert.equal(by.dkim, 'warn');
});

test('checkMailbox: wrong password stops at smtp', async () => {
  reset();
  const checks = await checkMailbox(cfg({ password: 'nope' }), { sendTest: true });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].level, 'bad');
});

test('isResendHost', () => {
  assert.ok(isResendHost('smtp.resend.com'));
  assert.ok(isResendHost('RESEND.COM.'));
  assert.ok(!isResendHost('notresend.com'));
  assert.ok(!isResendHost('smtp.gmail.com'));
});

// ---- parseInbound ----
const eml = (lines: string[]) => Buffer.from(lines.join('\r\n'));

test('parse: reply cuts the quoted history', async () => {
  const m = await parseInbound(7, eml([
    'From: Jo <jo@example.com>', 'To: me@acme.example', 'Subject: Re: Hello', 'Message-ID: <r1@example.com>',
    'In-Reply-To: <raven.abc@acme.example>', 'References: <x@y> <raven.abc@acme.example>', 'Date: Mon, 01 Jan 2024 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8', '', 'Sounds good, call me.', '', 'On Mon, 1 Jan 2024 at 09:00, Me <me@acme.example> wrote:', '> Hello', '> there'].concat('')));
  assert.equal(m.kind, 'reply');
  assert.equal(m.text, 'Sounds good, call me.');
  assert.deepEqual(m.refs, ['<raven.abc@acme.example>', '<x@y>']);
  assert.equal(m.from, 'jo@example.com');
  assert.equal(m.uid, 7);
  assert.equal(m.messageId, '<r1@example.com>');
});

test('parse: Re: without references is a reply, localised too; plain is other', async () => {
  const mk1 = (subject: string) => parseInbound(1, eml(['From: a@example.com', `Subject: ${subject}`, 'Content-Type: text/plain', '', 'hi', '']));
  assert.equal((await mk1('RE: hi')).kind, 'reply');
  assert.equal((await mk1('AW: hi')).kind, 'reply');
  assert.equal((await mk1('hello')).kind, 'other');
});

const dsn = (opts: { action: string; status: string; diag: string; rcpt: string; from?: string; id?: string }) => eml([
  `From: ${opts.from || 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>'}`, 'To: me@acme.example', 'Subject: Delivery Status Notification (Failure)',
  'Message-ID: <dsn1@x>', 'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B',
  'Content-Type: text/plain; charset=utf-8', '', `Delivery to ${opts.rcpt} failed.`, '', '--B',
  'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; googlemail.com', '',
  `Final-Recipient: rfc822; ${opts.rcpt}`, `Action: ${opts.action}`, `Status: ${opts.status}`, `Diagnostic-Code: smtp; ${opts.diag}`, '', '--B',
  'Content-Type: message/rfc822', '', 'From: me@acme.example', `To: ${opts.rcpt}`, `Message-ID: ${opts.id || '<raven.abc@acme.example>'}`, 'Subject: Hello', '', 'body', '', '--B--', '']);

test('parse: gmail-style bounce', async () => {
  const m = await parseInbound(2, dsn({ action: 'failed', status: '5.1.1', diag: '550 5.1.1 The email account that you tried to reach does not exist.', rcpt: 'nobody@example.org' }));
  assert.equal(m.kind, 'bounce');
  assert.equal(m.bounce?.permanent, true);
  assert.equal(m.bounce?.status, '5.1.1');
  assert.equal(m.bounce?.recipient, 'nobody@example.org');
  assert.equal(m.bounce?.originalMessageId, '<raven.abc@acme.example>');
  assert.match(m.bounce!.reason, /does not exist/);
});

test('parse: postfix/exim style bounce with rfc822-headers part', async () => {
  const m = await parseInbound(3, eml([
    'From: MAILER-DAEMON@mx.example.net (Mail Delivery System)', 'To: me@acme.example', 'Subject: Undelivered Mail Returned to Sender',
    'Content-Type: multipart/report; report-type=delivery-status; boundary="P"', '', '--P', 'Content-Type: text/plain', '', 'This is the mail system.', '', '--P',
    'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.example.net', '', 'Original-Recipient: rfc822;gone@example.org',
    'Final-Recipient: rfc822;gone@example.org', 'Action: failed', 'Status: 5.0.0', 'Diagnostic-Code: X-Postfix; host mx said: 550 User unknown', '', '--P',
    'Content-Type: text/rfc822-headers', '', 'Return-Path: <me@acme.example>', 'Message-ID: <raven.zzz@acme.example>', 'Subject: Hello', '', '--P--', '']));
  assert.equal(m.kind, 'bounce');
  assert.equal(m.bounce?.permanent, true);
  assert.equal(m.bounce?.originalMessageId, '<raven.zzz@acme.example>');
  assert.equal(m.bounce?.recipient, 'gone@example.org');
});

test('parse: temporary failure (4.x) bounce is not permanent', async () => {
  const m = await parseInbound(4, dsn({ action: 'failed', status: '4.2.2', diag: '452 4.2.2 mailbox full', rcpt: 'full@example.org' }));
  assert.equal(m.kind, 'bounce');
  assert.equal(m.bounce?.permanent, false);
});

test('parse: delayed DSN is other, not a bounce', async () => {
  const m = await parseInbound(5, dsn({ action: 'delayed', status: '4.4.1', diag: 'connection timed out', rcpt: 'slow@example.org' }));
  assert.equal(m.kind, 'other');
  assert.equal(m.bounce, undefined);
});

test('parse: out of office is auto_reply even with Re: and refs', async () => {
  const m = await parseInbound(6, eml(['From: jo@example.com', 'Subject: Re: Hello', 'In-Reply-To: <raven.abc@acme.example>', 'Auto-Submitted: auto-replied', 'Content-Type: text/plain', '', 'I am away until Monday.', '']));
  assert.equal(m.kind, 'auto_reply');
  const n = await parseInbound(6, eml(['From: jo@example.com', 'Subject: Re: Hello', 'X-Autoreply: yes', 'Content-Type: text/plain', '', 'Away.', '']));
  assert.equal(n.kind, 'auto_reply');
  const p = await parseInbound(6, eml(['From: jo@example.com', 'Subject: Re: Hello', 'Auto-Submitted: no', 'Content-Type: text/plain', '', 'Real.', '']));
  assert.equal(p.kind, 'reply');
});

test('a policy block refuses the recipient but does not mark the address dead', async () => {
  const dsn = (status: string, diag: string) => Buffer.from(['From: MAILER-DAEMON@mx.example.com', 'To: jo@acme.example', 'Subject: Undelivered', 'Content-Type: multipart/report; report-type=delivery-status; boundary="b"', 'MIME-Version: 1.0', '', '--b', 'Content-Type: text/plain', '', 'Not delivered.', '', '--b', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.example.com', '', 'Final-Recipient: rfc822; dana@example.com', 'Action: failed', `Status: ${status}`, `Diagnostic-Code: smtp; ${diag}`, '', '--b--', ''].join('\r\n'));
  const permanent = async (s: string, d: string) => (await parseInbound(1, dsn(s, d))).bounce?.permanent;
  assert.equal(await permanent('5.1.1', '550 5.1.1 user unknown'), true);
  assert.equal(await permanent('5.7.1', '550 5.7.1 blocked by policy'), false);
  assert.equal(await permanent('5.2.2', '552 5.2.2 mailbox full'), false);
});
