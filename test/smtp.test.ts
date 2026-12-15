import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.RAVEN_DATA_DIR = mkdtempSync(join(tmpdir(), 'raven-smtp-'));
process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_SEND_GAP_MS = '0';
process.env.RAVEN_BASE_URL = 'https://raven.example.test';
process.env.RESEND_API_KEY = '';

const { config } = await import('../src/config.ts');
const { openDb, q } = await import('../src/db.ts');
const core = await import('../src/core.ts');
const { runOp, describeOps } = await import('../src/ops.ts');
const { setTransport } = await import('../src/transport.ts');
const { setChecker, setFetcher, pollMailboxes } = await import('../src/mailboxes.ts');
const { createApp } = await import('../src/server.ts');
const { clickUrl, openUrl } = await import('../src/tracking.ts');
const { unseal } = await import('../src/crypto.ts');

const PERSON = { name: 'dashboard', projectId: null, canSend: true, person: true };
const KEY = { name: 'key:agent', projectId: null, canSend: true };
const run = (op: string, input: any, actor: any = PERSON) => runOp(actor, op, input) as Promise<any>;
const SECRET = 'hunter2-app-password';

type Sent = Parameters<Parameters<typeof setTransport>[0] & {}>[0];
const sent: Sent[] = [];
let next: (e: Sent) => any = (e) => ({ ok: true, providerId: `prov-${e.messageId}` });
const realFetch = globalThis.fetch;
let fetchCalls = 0;

const okChecks = [{ key: 'smtp', label: 'SMTP', level: 'ok', detail: 'ok' }, { key: 'imap', label: 'IMAP', level: 'ok', detail: 'ok' }];
let checkResult: any[] = okChecks;
const checked: any[] = [];

before(() => {
  openDb(':memory:');
  config.sendMode = 'live';
  globalThis.fetch = (async () => { fetchCalls++; throw new Error('network is off in tests'); }) as any;
  setTransport(async (e) => { sent.push(e); return next(e); });
  setChecker((async (cfg: any, opts: any) => { checked.push({ cfg, opts }); return checkResult.map((c) => ({ ...c })); }) as any);
  setFetcher((async () => { throw new Error('fetcher must not run here'); }) as any);
});
after(() => { globalThis.fetch = realFetch; setTransport(undefined); setChecker(undefined); setFetcher(undefined); });

const project = (slug: string) => q.get('SELECT * FROM projects WHERE slug = ?', slug)!;
const msg = (id: number) => q.get('SELECT * FROM messages WHERE id = ?', id)!;
const mailboxRow = (id: number) => q.get('SELECT * FROM mailboxes WHERE id = ?', id)!;
const input = (o: any = {}) => ({ provider: 'other', email: 'sam@acme.example', smtp_host: 'smtp.acme.example', smtp_port: 465, imap_host: 'imap.acme.example', imap_port: 993, password: SECRET, ...o });

async function company(slug: string, o: any = {}) {
  await run('save_project', { slug, name: slug, from_email: `hello@${slug}.example`, footer: `${slug}, 1 Main St` });
  const mb = await run('connect_mailbox', { project: slug, ...input({ email: `sam@${slug}.example` }), ...o });
  return { slug, mailboxId: mb.mailbox.id as number };
}
/** A subscriber with a one-email campaign through the company's default connection, queued (not yet sent). */
async function queued(slug: string, to = 'dana@example.com', body = 'Hi, see https://shop.example/pricing and https://raven.example.test/f/1/x/y.pdf') {
  const e = await run('create_email', { project: slug, name: 'e', subject: 'Hello', body });
  const c = await run('create_campaign', { project: slug, name: 'Welcome back', kind: 'sequence', steps: [{ email_id: e.id }] });
  await run('track_event', { project: slug, email: to, event: 'signup' });
  await run('enroll', { campaign_id: c.id, emails: [to] });
  await run('activate_campaign', { campaign_id: c.id });
  assert.equal(core.scheduleDue(), 1);
  return { campaign: c, message: q.get('SELECT * FROM messages WHERE campaign_id = ? AND to_email = ?', c.id, to)! };
}

test('connecting a mailbox: checked first, sealed, never returned, first mailbox of a company without Resend becomes the default', async () => {
  await run('save_project', { slug: 'alpha', name: 'Alpha', from_email: 'hello@alpha.example', footer: 'Alpha' });
  checkResult = [{ key: 'smtp', label: 'SMTP', level: 'bad', detail: 'login refused' }];
  await assert.rejects(run('connect_mailbox', { project: 'alpha', ...input({ email: 'sam@alpha.example' }) }), /login refused/);
  assert.equal(q.all('SELECT * FROM mailboxes').length, 0);
  checkResult = okChecks;
  const r = await run('connect_mailbox', { project: 'alpha', ...input({ email: 'Sam@Alpha.example' }) });
  assert.equal(r.mailbox.email, 'sam@alpha.example');
  assert.equal(r.mailbox.status, 'ok');
  assert.equal(r.mailbox.is_default, true);
  assert.equal(project('alpha').default_mailbox_id, r.mailbox.id);
  assert.equal(checked.at(-1).opts.sendTest, false);
  const row = mailboxRow(r.mailbox.id);
  assert.notEqual(row.password, SECRET);
  assert.equal(unseal(row.password), SECRET);
  const everything = JSON.stringify([r, await run('list_mailboxes', { project: 'alpha' }), await run('email_status', { project: 'alpha' }), await run('list_projects', {}), await run('stats', { project: 'alpha' }), q.all('SELECT * FROM audit')]);
  assert.ok(!everything.includes(SECRET));
  assert.ok(!everything.includes(row.password));
  // The same address twice is an error, not a second mailbox.
  await assert.rejects(run('connect_mailbox', { project: 'alpha', ...input({ email: 'sam@alpha.example' }) }), /already connected/);
});

test('editing: the saved password is kept, but a changed host or username needs it typed again', async () => {
  const { mailboxId } = await company('beta');
  const kept = await run('connect_mailbox', { project: 'beta', mailbox_id: mailboxId, from_name: 'Sam', email: 'sam@beta.example', smtp_host: 'smtp.acme.example', imap_host: 'imap.acme.example' });
  assert.equal(kept.mailbox.from_name, 'Sam');
  assert.equal(unseal(mailboxRow(mailboxId).password), SECRET);
  for (const change of [{ smtp_host: 'evil.example' }, { imap_host: 'evil.example' }, { username: 'someone-else' }]) {
    await assert.rejects(run('connect_mailbox', { project: 'beta', mailbox_id: mailboxId, ...change }), /enter the password again/);
    await assert.rejects(run('test_mailbox', { project: 'beta', mailbox_id: mailboxId, ...change }), /enter the password again/);
  }
  assert.equal(mailboxRow(mailboxId).smtp_host, 'smtp.acme.example');
  const moved = await run('connect_mailbox', { project: 'beta', mailbox_id: mailboxId, smtp_host: 'smtp.other.example', password: 'new-pass' });
  assert.equal(moved.mailbox.smtp_host, 'smtp.other.example');
  assert.equal(unseal(mailboxRow(mailboxId).password), 'new-pass');
});

test('keys, REST and MCP cannot run person-only operations; people can', async () => {
  await run('save_project', { slug: 'gamma', name: 'Gamma', from_email: 'hello@gamma.example' });
  const personOnly = describeOps().filter((o) => o.person_only).map((o) => o.name).sort();
  assert.deepEqual(personOnly, ['connect_mailbox', 'remove_mailbox', 'save_settings', 'set_default_connection', 'test_mailbox']);
  for (const op of personOnly) {
    await assert.rejects(run(op, { project: 'gamma', mailbox_id: 1, ...input() }, KEY), /only a person/);
  }
  const app = createApp();
  const { key } = await run('create_api_key', { name: 'agent', can_send: true }, PERSON);
  const rest = await app.request('/api/connect_mailbox', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'gamma', ...input({ email: 'sam@gamma.example' }) }) });
  assert.equal(rest.status, 403);
  assert.equal(q.all('SELECT * FROM mailboxes WHERE project_id = ?', project('gamma').id).length, 0);
  const mcp = (payload: any) => app.request('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(payload) });
  await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const list: any = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json();
  const names = list.result.tools.map((t: any) => t.name);
  for (const op of personOnly) assert.ok(!names.includes(op), op);
  assert.ok(names.includes('list_mailboxes') && names.includes('import_prospects'));
  const called: any = await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'connect_mailbox', arguments: { project: 'gamma', ...input() } } })).json();
  assert.ok(called.error || called.result?.isError);
  // A person (dashboard session) can.
  const ok = await run('connect_mailbox', { project: 'gamma', ...input({ email: 'sam@gamma.example' }) });
  assert.equal(ok.ok, true);
});

test('cold needs IMAP, the responsibility box and a non-Resend host; the same-domain warning is a warning', async () => {
  await run('save_project', { slug: 'delta', name: 'Delta', from_email: 'hello@delta.example' });
  await assert.rejects(run('connect_mailbox', { project: 'delta', ...input({ email: 'sam@delta.example', cold: true, accept_responsibility: true, imap_host: null }) }), /needs IMAP/);
  await assert.rejects(run('connect_mailbox', { project: 'delta', ...input({ email: 'sam@delta.example', cold: true }) }), /responsible/);
  await assert.rejects(run('connect_mailbox', { project: 'delta', ...input({ email: 'sam@delta.example', cold: true, accept_responsibility: true, smtp_host: 'smtp.resend.com.' }) }), /Resend/);
  const t = await run('test_mailbox', { project: 'delta', ...input({ email: 'sam@delta.example', cold: true }) });
  assert.equal(t.checks.find((c: any) => c.key === 'domain').level, 'warn'); // delta.example sends normal email too
  assert.equal(t.ok, true);
  assert.equal(checked.at(-1).opts.sendTest, true);
  const ok = await run('connect_mailbox', { project: 'delta', ...input({ email: 'cold@delta-mail.example', cold: true, accept_responsibility: true }) });
  assert.equal(ok.mailbox.cold, true);
  assert.equal(ok.mailbox.cold_accepted_by, 'dashboard');
  assert.ok(ok.mailbox.cold_accepted_at);
});

test('"mailbox-*" is reserved; senders list says via smtp/resend and cold; Resend logic never sees mailboxes', async () => {
  const { mailboxId } = await company('eps');
  await assert.rejects(run('save_project', { slug: 'eps', senders: [{ key: 'mailbox-1', from_email: 'x@eps.example' }] }), /reserved/);
  const p = (await run('list_projects', {})).find((x: any) => x.slug === 'eps');
  const bySender = Object.fromEntries(p.all_senders.map((s: any) => [s.key, s]));
  assert.equal(bySender.default.via, 'smtp');
  assert.equal(bySender.default.mailbox_id, mailboxId);
  assert.equal(bySender[`mailbox-${mailboxId}`].cold, false);
  assert.equal(core.resendSendersOf(project('eps')).length, 0); // default is a mailbox: no Resend sender, no domain
  const st = await run('email_status', { project: 'eps' });
  assert.equal(st.default_connection, 'smtp');
  assert.equal(st.can_send, true);
  assert.deepEqual(st.domains, []);
  assert.ok(!st.next_steps.some((s: string) => /Resend|domain/i.test(s)), st.next_steps.join('|'));
  await assert.rejects(run('add_domain', { project: 'eps' }), /no Resend domain/);
  assert.equal(fetchCalls, 0);
  // Back to Resend: the default sender is the company's own address again.
  await run('set_default_connection', { project: 'eps', mailbox_id: null });
  assert.equal((await run('email_status', { project: 'eps' })).default_connection, 'resend');
  assert.equal(core.senderFor(project('eps'), null).mailbox_id, null);
  await run('set_default_connection', { project: 'eps', mailbox_id: mailboxId });
});

test('an SMTP message carries its mailbox, a Message-ID and tracking; Resend never gets it', async () => {
  const { slug, mailboxId } = await company('zeta');
  const { message } = await queued(slug);
  assert.equal(message.mailbox_id, mailboxId);
  assert.match(message.rfc_message_id, /^<raven\.[\w-]+@zeta\.example>$/);
  assert.equal(message.from_addr, 'zeta <sam@zeta.example>'.replace('zeta <', '<').replace(/^<(.*)>$/, '$1'));
  sent.length = 0;
  await core.sendQueued();
  const e = sent.at(-1)!;
  assert.equal(e.mailbox!.password, SECRET);
  assert.equal(e.mailbox!.smtpHost, 'smtp.acme.example');
  assert.equal(e.apiKey, '');
  assert.equal(e.rfcMessageId, message.rfc_message_id);
  assert.match(e.headers['List-Unsubscribe'], /\/u\//);
  // Open image and click links are in what was sent, never in what is stored.
  assert.match(e.html, /raven\.example\.test\/o\/[\w.-]+\.gif/);
  assert.match(e.html, /href="https:\/\/raven\.example\.test\/c\//);
  assert.match(e.html, /href="https:\/\/raven\.example\.test\/u\//); // unsubscribe link untouched
  assert.doesNotMatch(msg(message.id).html, /\/o\/|\/c\//);
  // UTM is in what is stored, on the customer's link only.
  assert.match(msg(message.id).html, /https:\/\/shop\.example\/pricing\?utm_source=raven&amp;utm_medium=email&amp;utm_campaign=welcome-back&amp;utm_content=email-1|shop\.example\/pricing\?utm_source=raven&utm_medium=email&utm_campaign=welcome-back&utm_content=email-1/);
  assert.doesNotMatch(msg(message.id).html, /raven\.example\.test\/f\/1\/x\/y\.pdf\?utm/);
  assert.equal(msg(message.id).status, 'sent');
  assert.equal(fetchCalls, 0);
});

test('the real transport sends a mailbox message by SMTP only: a dead server means retry, never Resend', async () => {
  const { slug } = await company('eta', { smtp_host: '127.0.0.1', smtp_port: 1 });
  const { message } = await queued(slug);
  setTransport(undefined);
  try {
    await core.deliver(message.id);
  } finally {
    setTransport(async (e) => { sent.push(e); return next(e); });
  }
  const m = msg(message.id);
  assert.equal(m.status, 'queued');
  assert.equal(m.attempts, 1);
  assert.equal(m.smtp_started_at, null); // a failure before acceptance is safe to try again
  assert.match(m.error, /./);
  assert.equal(fetchCalls, 0);
});

test('a failing mailbox never falls back to Resend; it waits, blocks nobody and is fixed by a passing test', async () => {
  const a = await company('theta');
  const b = await company('iota');
  const qa = await queued('theta');
  const qb = await queued('iota');
  sent.length = 0;
  next = (e) => (e.mailbox?.email === 'sam@theta.example' ? { ok: false, retry: true, mailboxDown: true, error: 'login refused: use the 16-character app password' } : { ok: true, providerId: `p${e.messageId}` });
  await core.sendQueued();
  next = (e) => ({ ok: true, providerId: `prov-${e.messageId}` });
  assert.equal(mailboxRow(a.mailboxId).status, 'error');
  assert.match(mailboxRow(a.mailboxId).last_error, /app password/);
  const ma = msg(qa.message.id);
  assert.equal(ma.status, 'queued');
  assert.equal(ma.attempts, 0); // no attempt used up
  assert.equal(ma.smtp_started_at, null);
  assert.equal(msg(qb.message.id).status, 'sent'); // the other company is not blocked
  // Not tried again while the mailbox is in error, and never through Resend.
  sent.length = 0;
  await core.sendQueued();
  assert.equal(sent.length, 0);
  assert.equal(fetchCalls, 0);
  assert.ok(sent.every((e) => e.mailbox));
  const st = await run('email_status', { project: 'theta' });
  assert.equal(st.can_send, false);
  assert.ok(st.next_steps.some((s: string) => /not working/.test(s)));
  // A batch of one is not used up by the waiting message: the next one still goes.
  const qc = await queued('iota', 'next@example.com');
  sent.length = 0;
  assert.equal(await core.sendQueued(1), 1);
  assert.equal(msg(qc.message.id).status, 'sent');
  assert.equal(msg(qa.message.id).status, 'queued');
  sent.length = 0;
  // Even a direct delivery call does nothing while the mailbox is in error.
  await core.deliver(qa.message.id);
  assert.equal(sent.length, 0);
  // Testing the saved settings and passing brings it back.
  await run('test_mailbox', { project: 'theta', mailbox_id: a.mailboxId });
  assert.equal(mailboxRow(a.mailboxId).status, 'ok');
  await core.sendQueued();
  assert.equal(msg(qa.message.id).status, 'sent');
  assert.equal(sent.at(-1)!.mailbox!.email, 'sam@theta.example');
  void b;
});

test('a mailbox whose password cannot be read or that was removed fails its messages and never uses Resend', async () => {
  const a = await company('kappa');
  const qa = await queued('kappa');
  q.run('UPDATE mailboxes SET password = ? WHERE id = ?', 'not-a-sealed-value', a.mailboxId);
  sent.length = 0;
  await core.deliver(qa.message.id);
  assert.equal(msg(qa.message.id).status, 'failed');
  assert.match(msg(qa.message.id).error, /password cannot be read/);
  const b = await company('lambda');
  const qb = await queued('lambda');
  q.run('DELETE FROM mailboxes WHERE id = ?', b.mailboxId); // gone behind our back
  await core.deliver(qb.message.id);
  assert.equal(msg(qb.message.id).status, 'failed');
  assert.match(msg(qb.message.id).error, /removed/);
  assert.equal(sent.length, 0);
  assert.equal(fetchCalls, 0);
});

test('an SMTP message is never sent twice: crash mid-send, parallel calls, and the manual retry', async () => {
  const { slug } = await company('mu');
  const q1 = await queued(slug);
  // The mark is written before the send starts.
  let seen: any = 'none';
  next = (e) => { seen = msg(e.messageId).smtp_started_at; return { ok: true, providerId: 'x' }; };
  sent.length = 0;
  await Promise.all([core.deliver(q1.message.id), core.deliver(q1.message.id), core.deliver(q1.message.id)]);
  next = (e) => ({ ok: true, providerId: `prov-${e.messageId}` });
  assert.ok(seen);
  assert.equal(sent.length, 1);
  assert.equal(msg(q1.message.id).status, 'sent'); // the parallel callers did not fail it mid-send
  // A queued message that already has the mark (the server died during the send) is not sent again.
  const q2 = await queued(slug, 'eve@example.com');
  q.run(`UPDATE messages SET smtp_started_at = ? WHERE id = ?`, new Date().toISOString(), q2.message.id);
  sent.length = 0;
  await core.sendQueued();
  await core.deliver(q2.message.id);
  assert.equal(sent.length, 0);
  assert.equal(msg(q2.message.id).status, 'failed');
  assert.match(msg(q2.message.id).error, /may have been sent/);
  // Only a person asking to retry lifts the guard.
  await run('retry_message', { message_id: q2.message.id });
  assert.equal(msg(q2.message.id).smtp_started_at, null);
  await core.sendQueued();
  assert.equal(sent.length, 1);
  // A failure that certainly happened before acceptance clears the mark; an uncertain one fails.
  const q3 = await queued(slug, 'fay@example.com');
  next = () => ({ ok: false, retry: true, error: 'could not connect' });
  await core.deliver(q3.message.id);
  assert.equal(msg(q3.message.id).status, 'queued');
  assert.equal(msg(q3.message.id).smtp_started_at, null);
  next = () => ({ ok: false, retry: false, error: 'connection dropped after the message data: may have been sent' });
  await core.deliver(q3.message.id);
  next = (e) => ({ ok: true, providerId: `prov-${e.messageId}` });
  assert.equal(msg(q3.message.id).status, 'failed');
  sent.length = 0;
  await core.sendQueued();
  assert.equal(sent.length, 0);
});

test('an address the server refuses bounces the message and the contact, like a permanent Resend bounce', async () => {
  const { slug } = await company('nu');
  const qm = await queued(slug, 'ghost@example.com');
  next = () => ({ ok: false, retry: false, bounced: true, error: '550 5.1.1 user unknown' });
  await core.deliver(qm.message.id);
  next = (e) => ({ ok: true, providerId: `prov-${e.messageId}` });
  assert.equal(msg(qm.message.id).status, 'bounced');
  const c = q.get('SELECT * FROM contacts WHERE email = ?', 'ghost@example.com')!;
  assert.equal(c.status, 'bounced');
  assert.equal(q.all(`SELECT * FROM enrollments WHERE contact_id = ? AND status IN ('active', 'held')`, c.id).length, 0);
});

test('open and click tracking: signed, forward only, HEAD counts nothing, test messages count, bounced stays bounced', async () => {
  const { slug } = await company('xi');
  const qm = await queued(slug);
  await core.sendQueued();
  const app = createApp();
  const id = qm.message.id;
  const path = (u: string) => u.replace('https://raven.example.test', '');
  const url = 'https://shop.example/pricing';
  const get = (u: string, method = 'GET') => app.request(path(u), { method });

  const bad = await get(openUrl(id).replace(/\.[\w-]+\.gif$/, '.AAAA.gif'));
  assert.equal(bad.status, 200); // still a picture
  assert.equal(bad.headers.get('content-type'), 'image/gif');
  assert.equal(msg(id).opened_at, null);
  await get(openUrl(id), 'HEAD');
  assert.equal(msg(id).opened_at, null);
  const open = await get(openUrl(id));
  assert.equal(open.status, 200);
  assert.match(open.headers.get('cache-control')!, /no-store/);
  assert.equal(msg(id).status, 'opened');
  assert.ok(msg(id).opened_at && msg(id).delivered_at);

  const forged = clickUrl(id, url).replace(/\?u=.*/, `?u=${Buffer.from('https://evil.example/').toString('base64url')}`);
  assert.equal((await get(forged)).status, 404);
  await get(clickUrl(id, url), 'HEAD');
  assert.equal(msg(id).clicked_at, null);
  const click = await get(clickUrl(id, url));
  assert.equal(click.status, 302);
  assert.equal(click.headers.get('location'), url);
  assert.equal(msg(id).status, 'clicked');
  await get(openUrl(id)); // an open after a click does not move it back
  assert.equal(msg(id).status, 'clicked');

  // Never over bounced / complained / failed.
  for (const status of ['bounced', 'complained', 'failed']) {
    q.run(`UPDATE messages SET status = ?, opened_at = NULL, clicked_at = NULL WHERE id = ?`, status, id);
    await get(openUrl(id));
    await get(clickUrl(id, url));
    assert.equal(msg(id).status, status);
  }
  // A test message counts too.
  const e = await run('create_email', { project: slug, name: 't', subject: 't', body: 'x https://shop.example/a' });
  const t = await run('send_test', { email_id: e.id, to: 'sam@example.com' });
  assert.equal(t.message.status, 'sent');
  assert.match(sent.at(-1)!.html, /\/o\/.*\.gif/);
  await get(openUrl(t.message.id));
  assert.equal(msg(t.message.id).status, 'opened');
});

test('tracking switches: a campaign with opens and clicks off sends clean HTML; a message snapshots the setting', async () => {
  const { slug } = await company('omicron');
  const e = await run('create_email', { project: slug, name: 'e', subject: 's', body: 'See https://shop.example/x' });
  const c = await run('create_campaign', { project: slug, name: 'Plain', kind: 'sequence', steps: [{ email_id: e.id }], tracking: { opens: false, clicks: false, utm: { on: false } } });
  assert.deepEqual(c.tracking, { opens: false, clicks: false, utm: { on: false, source: 'raven', medium: 'email' } });
  assert.equal(c.utm_example, null);
  await run('track_event', { project: slug, email: 'g@example.com', event: 'x' });
  await run('enroll', { campaign_id: c.id, emails: ['g@example.com'] });
  await run('activate_campaign', { campaign_id: c.id });
  core.scheduleDue();
  await run('update_campaign', { campaign_id: c.id, tracking: { opens: true, clicks: true } }); // later change does not touch the queued message
  sent.length = 0;
  await core.sendQueued();
  assert.doesNotMatch(sent[0]!.html, /\/o\/|\/c\/|utm_/);
  const on = await run('update_campaign', { campaign_id: c.id, tracking: { utm: { on: true, campaign: 'spring', content: 'mail-{n}' } } });
  assert.equal(on.utm_example.utm_campaign, 'spring');
  assert.equal(on.utm_example.utm_content, 'mail-1');
  await assert.rejects(run('update_campaign', { campaign_id: c.id, tracking: { utm: { source: '  ' } } }), /source/);
});

test('UTM on Resend: tagged when stored, only the company link; old campaigns with no saved tracking stay untouched', async () => {
  await run('save_project', { slug: 'pi', name: 'Pi', from_email: 'hello@pi.example', footer: 'Pi' });
  const e = await run('create_email', { project: 'pi', name: 'e', subject: 's', body: 'See https://shop.example/x?ref=1 and https://shop.example/y?utm_source=mine' });
  const c = await run('create_campaign', { project: 'pi', name: 'Launch Day', kind: 'sequence', steps: [{ email_id: e.id }] });
  assert.equal(c.channel, 'normal');
  assert.equal(c.utm_example.utm_campaign, 'launch-day');
  const old = await run('create_campaign', { project: 'pi', name: 'Old one', kind: 'sequence', steps: [{ email_id: e.id }] });
  q.run('UPDATE campaigns SET tracking = NULL WHERE id = ?', old.id); // a row made before tracking existed
  assert.deepEqual((await run('get_campaign', { campaign_id: old.id })).tracking.utm.on, false);
  await run('track_event', { project: 'pi', email: 'a@example.com', event: 'x' });
  await run('track_event', { project: 'pi', email: 'b@example.com', event: 'x' });
  await run('enroll', { campaign_id: c.id, emails: ['a@example.com'] });
  await run('enroll', { campaign_id: old.id, emails: ['b@example.com'] });
  await run('activate_campaign', { campaign_id: c.id });
  await run('activate_campaign', { campaign_id: old.id });
  core.scheduleDue();
  sent.length = 0;
  await core.sendQueued();
  const toA = sent.find((s) => s.to === 'a@example.com')!;
  const toB = sent.find((s) => s.to === 'b@example.com')!;
  assert.equal(toA.mailbox, undefined);
  assert.match(toA.html, /https:\/\/shop\.example\/x\?ref=1&(amp;)?utm_source=raven/);
  assert.match(toA.html, /y\?utm_source=mine"/); // already tagged: left alone
  assert.doesNotMatch(toA.html, /\/o\/|\/c\//); // opens and clicks on Resend are Resend's business
  assert.doesNotMatch(toB.html, /utm_source=raven/);
  // Freezing: the automatic campaign name is fixed when the campaign first started.
  await run('update_campaign', { campaign_id: c.id, name: 'Renamed' });
  assert.equal((await run('get_campaign', { campaign_id: c.id })).utm_example.utm_campaign, 'launch-day');
  const pv = await run('preview_campaign', { campaign_id: c.id });
  assert.equal(pv.steps[0].utm.utm_content, 'email-1');
});

test('SMTP delivered: only with IMAP, a day later, after a check; a late bounce wins', async () => {
  const withImap = await company('rho');
  const noImap = await company('sigma', { imap_host: null, imap_port: null });
  const qa = await queued('rho');
  const qb = await queued('sigma');
  await core.sendQueued();
  const longAgo = new Date(Date.now() - 25 * 3600_000).toISOString();
  q.run('UPDATE messages SET sent_at = ? WHERE id IN (?, ?)', longAgo, qa.message.id, qb.message.id);
  assert.equal(core.markSmtpDelivered(), 0); // never checked: unknown
  q.run('UPDATE mailboxes SET last_checked_at = ? WHERE id IN (?, ?)', new Date(Date.parse(longAgo) + 3600_000).toISOString(), withImap.mailboxId, noImap.mailboxId);
  assert.equal(core.markSmtpDelivered(), 0); // checked, but before the 24 hours were up
  q.run('UPDATE mailboxes SET last_checked_at = ? WHERE id IN (?, ?)', new Date().toISOString(), withImap.mailboxId, noImap.mailboxId);
  assert.equal(core.markSmtpDelivered(), 1);
  assert.equal(msg(qa.message.id).status, 'delivered');
  assert.equal(msg(qa.message.id).delivered_at, new Date(Date.parse(longAgo) + 86_400_000).toISOString());
  assert.equal(msg(qb.message.id).status, 'sent'); // no IMAP: stays sent
  core.applyBounce(msg(qa.message.id), { status: 'bounced', reason: 'late bounce', suppress: true, clearDelivered: true });
  assert.equal(msg(qa.message.id).status, 'bounced');
  assert.equal(msg(qa.message.id).delivered_at, null);
});

test('log mode: no SMTP, no IMAP; connecting still checks because the person asked', async () => {
  config.sendMode = 'log';
  try {
    const { slug, mailboxId } = await company('tau');
    assert.ok(mailboxId);
    const qm = await queued(slug);
    let imap = 0;
    setFetcher((async () => { imap++; return { mails: [], uidValidity: '1', lastUid: 1 }; }) as any);
    assert.equal(await pollMailboxes(), 0);
    assert.equal(imap, 0);
    // The real transport in log mode answers by itself: no SMTP (the host here would not even resolve) and no Resend.
    setTransport(undefined);
    await core.sendQueued();
    assert.equal(msg(qm.message.id).status, 'sent');
    assert.equal(msg(qm.message.id).provider_id, `log-${qm.message.id}`);
    assert.equal(fetchCalls, 0);
  } finally {
    setTransport(async (e) => { sent.push(e); return next(e); });
    setFetcher((async () => { throw new Error('fetcher must not run here'); }) as any);
    config.sendMode = 'live';
  }
});

test('remove_mailbox: refused while a campaign sends from it, then clears the default', async () => {
  const { slug, mailboxId } = await company('upsilon');
  const e = await run('create_email', { project: slug, name: 'e', subject: 's', body: 'x' });
  const c = await run('create_campaign', { project: slug, name: 'Uses default', kind: 'sequence', steps: [{ email_id: e.id }] });
  await assert.rejects(run('remove_mailbox', { mailbox_id: mailboxId }), /Uses default/); // no Resend key: default means this mailbox
  await run('archive_campaign', { campaign_id: c.id });
  const c2 = await run('create_campaign', { project: slug, name: 'By key', kind: 'sequence', steps: [{ email_id: e.id }], sender: `mailbox-${mailboxId}` });
  await assert.rejects(run('remove_mailbox', { mailbox_id: mailboxId }), /By key/);
  await run('archive_campaign', { campaign_id: c2.id });
  await run('remove_mailbox', { mailbox_id: mailboxId });
  assert.equal(project(slug).default_mailbox_id, null);
  assert.equal(q.all('SELECT * FROM mailboxes WHERE id = ?', mailboxId).length, 0);
});

test('delete_project removes mailboxes and replies', async () => {
  const { slug, mailboxId } = await company('phi');
  await run('delete_project', { project: slug, confirm: slug });
  assert.equal(q.all('SELECT * FROM mailboxes WHERE id = ?', mailboxId).length, 0);
});

test('a database from before SMTP upgrades in place and keeps behaving', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raven-upgrade-smtp-'));
  const script = join(dir, 'old.ts');
  writeFileSync(script, `
    import { DatabaseSync } from 'node:sqlite';
    const d = new DatabaseSync(process.argv[2]);
    d.exec(\`
      CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, from_email TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '', footer TEXT NOT NULL DEFAULT '', test_recipients TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, senders TEXT NOT NULL DEFAULT '[]', daily_cap INTEGER, resend_key TEXT, webhook_id TEXT, webhook_secret TEXT);
      CREATE TABLE contacts (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', vars TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'subscribed', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, email));
      CREATE TABLE campaigns (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', audience TEXT NOT NULL DEFAULT '{}', scheduled_at TEXT, approved_by TEXT, approved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sender TEXT, settings TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, contact_id INTEGER, campaign_id INTEGER, enrollment_id INTEGER, email_id INTEGER, is_test INTEGER NOT NULL DEFAULT 0, to_email TEXT NOT NULL, subject TEXT NOT NULL, html TEXT NOT NULL, text TEXT NOT NULL, attachments TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, provider_id TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, created_at TEXT NOT NULL, sent_at TEXT, delivered_at TEXT, opened_at TEXT, clicked_at TEXT, from_addr TEXT, reply_to TEXT);
      INSERT INTO projects (slug, name, from_email, created_at) VALUES ('old', 'Old', 'a@old.test', 'x');
      INSERT INTO contacts (project_id, email, created_at, updated_at) VALUES (1, 'c@old.test', 'x', 'x');
      INSERT INTO campaigns (project_id, name, kind, status, created_at, updated_at) VALUES (1, 'Welcome', 'sequence', 'paused', 'x', 'x');
      INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at) VALUES (1, 1, 'c@old.test', 's', 'h', 't', 'sent', 'x');
    \`);
    d.close();`);
  const dbFile = join(dir, 'raven.db');
  execFileSync('node', [script, dbFile]);
  const check = join(dir, 'check.ts');
  writeFileSync(check, `
    process.env.RAVEN_SEND_MODE = 'log';
    const { openDb, q } = await import(${JSON.stringify(join(import.meta.dirname, '..', 'src', 'db.ts'))});
    const core = await import(${JSON.stringify(join(import.meta.dirname, '..', 'src', 'core.ts'))});
    openDb(process.argv[2]);
    openDb(process.argv[2]); // twice is harmless
    const cols = (t) => q.all('PRAGMA table_info(' + t + ')').map((c) => c.name);
    const a = { kind: cols('contacts').includes('kind'), channel: cols('campaigns').includes('channel'), tracking: cols('campaigns').includes('tracking'), mailbox: cols('messages').includes('mailbox_id'), started: cols('messages').includes('smtp_started_at'), def: cols('projects').includes('default_mailbox_id') };
    const tables = q.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
    const camp = core.listCampaigns({ name: 't', projectId: null, canSend: true }, { project: 'old' })[0];
    const c = q.get('SELECT kind, source, country FROM contacts');
    const m = q.get('SELECT channel, mailbox_id FROM messages');
    const p = core.listProjects({ name: 't', projectId: null, canSend: true })[0];
    console.log(JSON.stringify({ a, tables: tables.filter((t) => ['mailboxes', 'replies'].includes(t)).sort(), channel: camp.channel, utm: camp.tracking.utm.on, example: camp.utm_example, c, m, via: p.all_senders[0].via }));
  `);
  const out = JSON.parse(execFileSync('node', [check, dbFile], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  assert.deepEqual(out, {
    a: { kind: true, channel: true, tracking: true, mailbox: true, started: true, def: true }, tables: ['mailboxes', 'replies'],
    channel: 'normal', utm: false, example: null, c: { kind: 'subscriber', source: '', country: '' }, m: { channel: 'normal', mailbox_id: null }, via: 'resend',
  });
});
