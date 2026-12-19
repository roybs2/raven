import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

process.env.RAVEN_DATA_DIR = mkdtempSync(join(tmpdir(), 'raven-test-'));
process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_SEND_GAP_MS = '0';
process.env.RAVEN_RESEND_WEBHOOK = '';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('test-webhook-secret').toString('base64');

const { openDb, q, later } = await import('../src/db.ts');
const core = await import('../src/core.ts');
const { runOp } = await import('../src/ops.ts');
const { setTransport } = await import('../src/transport.ts');
const { render } = await import('../src/render.ts');
const { unsubscribeToken, readUnsubscribeToken } = await import('../src/crypto.ts');
const { createApp } = await import('../src/server.ts');

const ADMIN = { name: 'admin', projectId: null, canSend: true };
const sent: any[] = [];
const run = (op: string, input: any, actor: any = ADMIN) => runOp(actor, op, input) as Promise<any>;

before(async () => {
  openDb(':memory:');
  setTransport(async (e) => { sent.push(e); return { ok: true, providerId: `prov-${e.messageId}` }; });
  await run('save_project', { slug: 'acme', name: 'Acme', from_email: 'hello@acme.example', footer: 'Acme, 1 Main St', test_recipients: ['sam@example.com'] });
  await run('save_project', { slug: 'globex', name: 'Globex', from_email: 'sam@globex.example' });
});

test('render: vars, fallbacks, escaping, missing vars, footer', () => {
  const r = render({ subject: 'Hi {{first_name | there}}', body: 'Hello {{name}}\nSee https://x.com/a\n\nUse {{channel}}', format: 'text', vars: { name: '<Bo>' }, project: { name: 'P', footer: 'Addr' }, unsubscribeUrl: 'https://r/u/1' });
  assert.equal(r.subject, 'Hi there');
  assert.deepEqual(r.missing, ['channel']);
  assert.match(r.html, /Hello &lt;Bo&gt;/);
  assert.match(r.html, /<a href="https:\/\/x.com\/a">/);
  assert.match(r.text, /Unsubscribe: https:\/\/r\/u\/1/);
  const h = render({ subject: 's', body: '<p>Hi {{name}}</p>', format: 'html', vars: { name: '<script>' }, project: { name: 'P', footer: '' }, unsubscribeUrl: 'u' });
  assert.doesNotMatch(h.html, /<script>/);
  const md = render({ subject: 's', body: '# Title\n\n[link](https://a.b)', format: 'markdown', vars: {}, project: { name: 'P', footer: '' }, unsubscribeUrl: 'u' });
  assert.match(md.html, /<h1>Title<\/h1>/);
  assert.match(md.text, /link \(https:\/\/a.b\)/);
});

test('signup event enrolls into a welcome sequence and steps go out on schedule', async () => {
  const e1 = await run('create_email', { project: 'acme', name: 'welcome 1', subject: 'Welcome {{first_name | friend}}', body: 'Hi {{first_name | there}}, welcome to Acme.' });
  const e2 = await run('create_email', { project: 'acme', name: 'welcome 2', subject: 'Day 1 tips', format: 'markdown', body: '**Tip:** set a timer.' });
  const camp = await run('create_campaign', { project: 'acme', name: 'Welcome', kind: 'sequence', steps: [{ email_id: e1.id }, { email_id: e2.id, delay_minutes: 1440 }] });
  await run('create_trigger', { project: 'acme', event: 'signup', action: 'enroll', campaign_id: camp.id });
  await run('create_trigger', { project: 'acme', event: 'signup', action: 'tag', tag: 'Customer' });

  const ev = await run('track_event', { project: 'acme', email: 'Dana@Example.com', name: 'Dana Levi', event: 'signup', vars: { plan: 'free' } });
  assert.equal(ev.contact.email, 'dana@example.com');
  assert.deepEqual(ev.contact.tags, ['customer']);
  assert.equal(ev.triggers.length, 2);

  // Draft: nothing goes out yet.
  assert.equal(core.scheduleDue(), 0);
  await run('activate_campaign', { campaign_id: camp.id });
  assert.equal(core.scheduleDue(), 1);
  await core.sendQueued();
  assert.equal(sent.at(-1).subject, 'Welcome Dana');
  assert.equal(sent.at(-1).from, 'Acme <hello@acme.example>');
  assert.match(sent.at(-1).headers['List-Unsubscribe'], /\/u\//);

  // Second step waits a day.
  assert.equal(core.scheduleDue(), 0);
  assert.equal(core.scheduleDue(later(1441)), 1);
  await core.sendQueued();
  assert.equal(sent.at(-1).subject, 'Day 1 tips');
  const c = await run('get_campaign', { campaign_id: camp.id });
  assert.equal(c.enrollments.done, 1);
  assert.equal(c.messages.sent, 2);

  // A second signup event does not enroll twice.
  const again = await run('track_event', { project: 'acme', email: 'dana@example.com', event: 'signup' });
  assert.equal(again.triggers[0].result, 'already');
});

test('a repeated signup event (an app retrying) does not enroll twice, also after the sequence is stopped', async () => {
  const e = await run('create_email', { project: 'globex', name: 'repeat', subject: 'repeat', body: 'hi' });
  const c = await run('create_campaign', { project: 'globex', name: 'repeat', kind: 'sequence', steps: [{ email_id: e.id }] });
  const t = await run('create_trigger', { project: 'globex', event: 'signup_repeat', action: 'enroll', campaign_id: c.id });
  const signup = async () => (await run('track_event', { project: 'globex', email: 'twice@x.com', event: 'signup_repeat' })).triggers[0].result;
  assert.equal(await signup(), 'enrolled');
  assert.equal(await signup(), 'already');
  await run('unenroll', { campaign_id: c.id, email: 'twice@x.com' });
  assert.equal(await signup(), 'already');
  assert.deepEqual(q.all('SELECT status FROM enrollments WHERE campaign_id = ?', c.id).map((r) => r.status), ['stopped']);
  await run('delete_trigger', { trigger_id: t.id });
});

test('an email missing a required var is held, then sent once the var is set (Globex channel rule)', async () => {
  const e = await run('create_email', { project: 'globex', name: 'connect', subject: 'Your assistant on {{channel}}', body: 'Open {{channel}}. Guide: {{guide_url}}' });
  const camp = await run('create_campaign', { project: 'globex', name: 'Onboarding', kind: 'sequence', steps: [{ email_id: e.id }] });
  await run('create_trigger', { project: 'globex', event: 'signup', action: 'enroll', campaign_id: camp.id });
  await run('activate_campaign', { campaign_id: camp.id });
  await run('track_event', { project: 'globex', email: 'gc@prime.com', event: 'signup' });
  core.scheduleDue();
  const held = await run('list_messages', { project: 'globex', status: 'held' });
  assert.equal(held.total, 1);
  assert.match(held.messages[0].error, /channel, guide_url/);

  const before = sent.length;
  await run('save_contact', { project: 'globex', email: 'gc@prime.com', vars: { channel: 'WhatsApp', guide_url: 'https://globex.example/help/whatsapp' } });
  core.scheduleDue();
  await core.sendQueued();
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1).subject, 'Your assistant on WhatsApp');
  assert.match(sent.at(-1).text, /help\/whatsapp/);
});

test('broadcast goes only to the tagged, subscribed audience, then finishes', async () => {
  for (const [email, tags] of [['a@x.com', ['newsletter']], ['b@x.com', ['newsletter', 'vip']], ['c@x.com', []]] as const)
    await run('save_contact', { project: 'acme', email, tags });
  await run('set_contact_status', { project: 'acme', email: 'b@x.com', status: 'unsubscribed' });
  const e = await run('create_email', { project: 'acme', name: 'Dec news', subject: 'What is new', format: 'html', body: '<h1>News</h1><p>Hi {{first_name | there}}</p>' });
  const b = await run('create_campaign', { project: 'acme', name: 'Dec newsletter', kind: 'broadcast', email_id: e.id, audience: { tags_any: ['newsletter'] } });
  assert.equal((await run('get_campaign', { campaign_id: b.id })).audience_size, 1);
  await run('activate_campaign', { campaign_id: b.id });
  const before = sent.length;
  core.scheduleDue();
  await core.sendQueued();
  core.scheduleDue();
  assert.deepEqual(sent.slice(before).map((s) => s.to), ['a@x.com']);
  assert.equal((await run('get_campaign', { campaign_id: b.id })).status, 'sent');
  await assert.rejects(run('update_campaign', { campaign_id: b.id, name: 'x' }), /cannot change/);
});

test('unsubscribe link stops everything for that contact', async () => {
  const ct = q.get(`SELECT * FROM contacts WHERE email = 'gc@prime.com'`)!;
  assert.equal(readUnsubscribeToken(unsubscribeToken(ct.id)), ct.id);
  assert.equal(readUnsubscribeToken(`${ct.id.toString(36)}.forged`), null);
  const app = createApp();
  const res = await app.request(`/u/${unsubscribeToken(ct.id)}`, { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(q.get('SELECT status FROM contacts WHERE id = ?', ct.id)!.status, 'unsubscribed');
  const r = await run('enroll', { campaign_id: q.get(`SELECT id FROM campaigns WHERE name = 'Onboarding'`)!.id, emails: ['gc@prime.com'] });
  assert.equal(r.unsubscribed, 1);
});

test('keys: agents draft but cannot send; project keys stay in their project', async () => {
  const agent = { name: 'agent', projectId: q.get(`SELECT id FROM projects WHERE slug='acme'`)!.id, canSend: false };
  const e = await run('create_email', { project: 'acme', name: 'draft', subject: 'x', body: 'y' }, agent);
  const camp = await run('create_campaign', { project: 'acme', name: 'agent seq', kind: 'sequence', steps: [{ email_id: e.id }] }, agent);
  await assert.rejects(run('activate_campaign', { campaign_id: camp.id }, agent), /cannot start sending/);
  await assert.rejects(run('list_emails', { project: 'globex' }, agent), /cannot use project/);
  await assert.rejects(run('get_email', { email_id: 1 + 1000 }, agent), /not found/);
  await assert.rejects(run('send_test', { email_id: e.id, to: 'stranger@x.com' }, agent), /test recipients/);
  const t = await run('send_test', { email_id: e.id, to: 'sam@example.com' }, agent);
  assert.equal(t.message.status, 'sent');
  assert.match(sent.at(-1).subject, /^\[TEST\]/);
  // Sam approves, then an agent edit to the steps pauses it again.
  await run('activate_campaign', { campaign_id: camp.id });
  const edited = await run('update_campaign', { campaign_id: camp.id, steps: [{ email_id: e.id, delay_minutes: 5 }] }, agent);
  assert.equal(edited.status, 'paused');
});

test('HTTP API and MCP use API keys', async () => {
  const app = createApp();
  const { key } = await run('create_api_key', { name: 'acme-app', project: 'acme' });
  const unauth = await app.request('/api/stats', { method: 'POST', body: JSON.stringify({ project: 'acme' }) });
  assert.equal(unauth.status, 401);
  const res = await app.request('/api/track_event', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'acme', email: 'new@x.com', event: 'signup' }) });
  const body: any = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.result.triggers.length, 2);
  const bad = await app.request('/api/track_event', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ project: 'acme' }) });
  assert.equal(bad.status, 400);

  const mcp = (payload: any) => app.request('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(payload) });
  const init: any = await (await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json();
  assert.equal(init.result.serverInfo.name, 'raven');
  const list: any = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json();
  assert.ok(list.result.tools.some((t: any) => t.name === 'track_event'));
  const call: any = await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stats', arguments: { project: 'acme' } } })).json();
  assert.equal(JSON.parse(call.result.content[0].text).project, 'acme');
  const denied: any = await (await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'stats', arguments: { project: 'globex' } } })).json();
  assert.equal(denied.result.isError, true);
});

const resendPost = (payload: any, o: { id?: string; sig?: string; ts?: string; raw?: string } = {}) => {
  const body = o.raw ?? JSON.stringify(payload);
  const id = o.id ?? `msg_${Math.random().toString(36).slice(2)}`, ts = o.ts ?? String(Math.floor(Date.now() / 1000));
  const sig = o.sig ?? 'v1,' + createHmac('sha256', Buffer.from('test-webhook-secret')).update(`${id}.${ts}.${body}`).digest('base64');
  return createApp().request('/webhooks/resend', { method: 'POST', headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': sig }, body });
};
const message = (id: number) => q.get('SELECT * FROM messages WHERE id = ?', id)!;
const contactStatus = (id: number) => q.get('SELECT status FROM contacts WHERE id = ?', id)!.status;
/** A sequence with one sent message per address. */
async function sentCampaign(name: string, emails: string[]) {
  const e = await run('create_email', { project: 'globex', name, subject: name, body: 'hi' });
  const c = await run('create_campaign', { project: 'globex', name, kind: 'sequence', steps: [{ email_id: e.id }, { email_id: e.id, delay_minutes: 1440 }] });
  await run('enroll', { campaign_id: c.id, emails });
  await run('activate_campaign', { campaign_id: c.id });
  core.scheduleDue();
  await core.sendQueued();
  const msgs = emails.map((to) => q.get('SELECT * FROM messages WHERE campaign_id = ? AND to_email = ?', c.id, to)!);
  return { campaignId: c.id as number, msgs };
}

test('Resend webhooks: signature checked; delivered, opened and bounced tracked', async () => {
  const m = q.get(`SELECT * FROM messages WHERE to_email = 'a@x.com'`)!;
  const delivered = { type: 'email.delivered', data: { email_id: m.provider_id } };
  assert.equal((await resendPost(delivered, { sig: 'v1,AAAA' })).status, 401);
  assert.equal((await resendPost(delivered, { ts: String(Math.floor(Date.now() / 1000) - 3600) })).status, 401);
  assert.equal((await resendPost(delivered, { ts: 'soon' })).status, 401);
  assert.equal((await resendPost(null, { raw: 'not json' })).status, 400);
  assert.equal(message(m.id).delivered_at, null);
  await resendPost(delivered);
  await resendPost({ type: 'email.opened', data: { email_id: m.provider_id } });
  const row = message(m.id);
  assert.equal(row.status, 'opened');
  assert.ok(row.delivered_at && row.opened_at);
  await resendPost({ type: 'email.bounced', data: { email_id: m.provider_id, bounce: { type: 'Permanent', subType: 'General', message: 'no such user' } } });
  assert.equal(contactStatus(m.contact_id), 'bounced');
});

test('Resend webhooks: campaign and project stats are real; event times kept; order does not matter', async () => {
  const before = (await run('stats', { project: 'globex' })).messages;
  const { campaignId, msgs: [a, b, c, d] } = await sentCampaign('hook stats', ['h1@x.com', 'h2@x.com', 'h3@x.com', 'h4@x.com']);
  const ev = (type: string, m: any, extra = {}) => resendPost({ type: `email.${type}`, created_at: '2026-12-13T20:00:00.000Z', data: { email_id: m.provider_id, ...extra } });
  // a: clicked arrives before delivered.
  await ev('clicked', a); await ev('delivered', a);
  await ev('delivered', b);
  await ev('bounced', c, { bounce: { type: 'Permanent', message: 'no such user' } });
  // d: a late bounce or open does not hide the complaint.
  await ev('delivered', d); await ev('complained', d); await ev('opened', d); await ev('bounced', d);

  assert.equal(message(a.id).status, 'clicked');
  assert.equal(message(a.id).delivered_at, '2026-12-13T20:00:00.000Z');
  assert.equal(message(c.id).error, 'no such user');
  assert.equal(message(d.id).status, 'complained');
  assert.equal(contactStatus(d.contact_id), 'complained');
  assert.equal(q.get('SELECT status FROM enrollments WHERE id = ?', c.enrollment_id)!.status, 'stopped');
  assert.equal(q.get('SELECT status FROM enrollments WHERE id = ?', a.enrollment_id)!.status, 'active');

  const expected = { sent: 4, delivered: 3, opened: 2, clicked: 1, bounced: 1, complained: 1 };
  const camp = (await run('get_campaign', { campaign_id: campaignId })).messages;
  const proj = (await run('stats', { project: 'globex' })).messages;
  for (const [k, n] of Object.entries(expected)) {
    assert.equal(camp[k], n, `campaign ${k}`);
    assert.equal(proj[k] - (before[k] ?? 0), n, `project ${k}`);
  }
});

test('Resend webhooks: only a Permanent bounce stops mail to the contact', async () => {
  const { campaignId, msgs: [full, unknown, untyped, dead] } = await sentCampaign('hook soft bounce', ['s1@x.com', 's2@x.com', 's3@x.com', 's4@x.com']);
  const bounce = (m: any, b?: object) => resendPost({ type: 'email.bounced', data: { email_id: m.provider_id, bounce: b } });
  const enrollment = (m: any) => q.get('SELECT status FROM enrollments WHERE id = ?', m.enrollment_id)!.status;
  await bounce(full, { type: 'Transient', subType: 'MailboxFull', message: 'mailbox full' });
  await bounce(unknown, { type: 'Undetermined', subType: 'Undetermined', message: 'unknown' });
  await bounce(untyped);
  await bounce(dead, { type: 'Permanent', subType: 'General', message: 'no such user' });
  for (const m of [full, unknown, untyped]) {
    assert.equal(message(m.id).status, 'bounced'); // still counted in the stats
    assert.equal(contactStatus(m.contact_id), 'subscribed');
    assert.equal(enrollment(m), 'active');
  }
  assert.equal(message(full.id).error, 'mailbox full');
  assert.equal(contactStatus(dead.contact_id), 'bounced');
  assert.equal(enrollment(dead), 'stopped');

  // The next step still goes to the soft-bounced contacts, and a later hard bounce does stop them.
  q.run(`UPDATE enrollments SET next_run_at = '2020-01-01T00:00:00.000Z' WHERE campaign_id = ? AND status = 'active'`, campaignId);
  core.scheduleDue();
  await core.sendQueued();
  const sent = (m: any) => q.all('SELECT * FROM messages WHERE enrollment_id = ? AND sent_at IS NOT NULL ORDER BY id', m.enrollment_id);
  assert.equal(sent(full).length, 2);
  assert.equal(sent(dead).length, 1);
  await bounce(sent(full)[1], { type: 'Permanent', message: 'mailbox gone' });
  assert.equal(contactStatus(full.contact_id), 'bounced');
});

test('Resend webhooks: a redelivery (same svix-id) is applied once', async () => {
  const { msgs: [m] } = await sentCampaign('hook redelivery', ['again@x.com']);
  const bounce = { type: 'email.bounced', data: { email_id: m.provider_id, bounce: { type: 'Permanent' } } };
  assert.deepEqual(await (await resendPost(bounce, { id: 'dup_1' })).json(), { ok: true });
  // Sam fixes the contact by hand; the redelivered bounce must not block it again.
  q.run(`UPDATE contacts SET status = 'subscribed' WHERE id = ?`, m.contact_id);
  const again = await resendPost(bounce, { id: 'dup_1' });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { duplicate: true });
  assert.equal(contactStatus(m.contact_id), 'subscribed');
});

test('Resend webhooks: emails Raven did not send and other event types are ignored', async () => {
  assert.deepEqual(await (await resendPost({ type: 'email.delivered', data: { email_id: 'someone-elses' } })).json(), { ignored: true });
  assert.deepEqual(await (await resendPost({ type: 'email.delivered', data: { email_id: 'x', tags: { raven_message: 'abc' } } })).json(), { ignored: true });
  assert.deepEqual(await (await resendPost({ type: 'contact.created', data: {} })).json(), { ignored: true });
});

test('Resend webhooks: an event that beats (or outlives) the send answer is matched by tag, and the email is not resent', async () => {
  const e = await run('create_email', { project: 'globex', name: 'race', subject: 'race', body: 'hi' });
  const c = await run('create_campaign', { project: 'globex', name: 'race', kind: 'sequence', steps: [{ email_id: e.id }] });
  await run('enroll', { campaign_id: c.id, emails: ['fast@x.com', 'lost@x.com'] });
  await run('activate_campaign', { campaign_id: c.id });
  core.scheduleDue();
  const calls: string[] = [];
  setTransport(async (m) => {
    calls.push(m.to);
    const ev = (to: string) => resendPost({ type: 'email.delivered', data: { email_id: `race-${m.messageId}`, to: [to], tags: { raven_message: String(m.messageId) } } });
    assert.deepEqual(await (await ev('other@x.com')).json(), { ignored: true }); // another Raven's message with the same id
    assert.deepEqual(await (await ev(m.to)).json(), { ok: true });
    return m.to === 'fast@x.com' ? { ok: true, providerId: `race-${m.messageId}` } : { ok: false, retry: true, error: 'network: timeout' };
  });
  try {
    await core.sendQueued();
    await core.sendQueued();
  } finally {
    setTransport(async (m) => { sent.push(m); return { ok: true, providerId: `prov-${m.messageId}` }; });
  }
  assert.deepEqual(calls, ['fast@x.com', 'lost@x.com']);
  for (const to of calls) {
    const m = q.get('SELECT * FROM messages WHERE campaign_id = ? AND to_email = ?', c.id, to)!;
    assert.equal(m.status, 'delivered');
    assert.equal(m.provider_id, `race-${m.id}`);
    assert.ok(m.sent_at && m.delivered_at);
    assert.equal(m.error, null);
  }
});

test('Resend webhooks: without a secret nothing is accepted', async () => {
  const { config } = await import('../src/config.ts');
  const secret = config.resendWebhookSecret;
  config.resendWebhookSecret = '';
  try { assert.equal((await resendPost({ type: 'email.delivered', data: { email_id: 'x' } })).status, 503); } finally { config.resendWebhookSecret = secret; }
});

test('files: upload, attach, public link', async () => {
  const f = await run('upload_file', { project: 'acme', filename: 'guide.pdf', content_type: 'application/pdf', content_base64: Buffer.from('%PDF-1.4 hi').toString('base64') });
  const e = await run('create_email', { project: 'acme', name: 'with file', subject: 'Guide', body: 'Attached.', attachments: [{ file_id: f.id, as: 'attachment' }] });
  await run('send_test', { email_id: e.id, to: 'sam@example.com' });
  assert.equal(sent.at(-1).attachments[0].filename, 'guide.pdf');
  const app = createApp();
  const res = await app.request(new URL(f.url).pathname);
  assert.equal(await res.text(), '%PDF-1.4 hi');
  const p = await run('preview_email', { email_id: e.id });
  assert.equal(p.would_hold, false);
});

test('senders: a project has more than one from address and each campaign picks one', async () => {
  await run('save_project', { slug: 'initech', name: 'Initech', from_email: 'sam@initech.example', from_name: 'Sam from Initech', reply_to: 'sam@initech.example',
    senders: [{ key: 'cold', from_email: 'Sam@GetInitech.example', from_name: 'Sam from Initech', reply_to: 'sam@getinitech.example' }] });
  const [p] = (await run('list_projects', {})).filter((x: any) => x.slug === 'initech');
  assert.deepEqual(p.all_senders.map((s: any) => s.from), ['Sam from Initech <sam@initech.example>', 'Sam from Initech <sam@getinitech.example>']);
  await assert.rejects(run('save_project', { slug: 'initech', senders: [{ key: 'default', from_email: 'a@b.co' }] }), /default/);

  const e = await run('create_email', { project: 'initech', name: 'hi', subject: 'Hi', body: 'Hello' });
  await assert.rejects(run('create_campaign', { project: 'initech', name: 'x', kind: 'sequence', sender: 'nope' }), /no sender "nope"/);
  const users = await run('create_campaign', { project: 'initech', name: 'Users', kind: 'sequence', steps: [{ email_id: e.id }] });
  const cold = await run('create_campaign', { project: 'initech', name: 'Cold', kind: 'sequence', steps: [{ email_id: e.id }], sender: 'cold' });
  assert.equal(users.sender, 'default');
  assert.equal(cold.from, 'Sam from Initech <sam@getinitech.example>');
  for (const c of [users, cold]) { await run('activate_campaign', { campaign_id: c.id }); await run('enroll', { campaign_id: c.id, emails: ['owner@example.com'] }); }
  sent.length = 0;
  core.scheduleDue();
  await core.sendQueued();
  assert.deepEqual(sent.filter((m) => m.from.includes("Initech")).map((m) => [m.from, m.replyTo]).sort(), [['Sam from Initech <sam@getinitech.example>', 'sam@getinitech.example'], ['Sam from Initech <sam@initech.example>', 'sam@initech.example']]);

  // A sender a campaign uses cannot be removed; a test send uses the campaign's sender.
  await assert.rejects(run('save_project', { slug: 'initech', senders: [] }), /used by campaign "Cold"/);
  sent.length = 0;
  await run('send_test', { email_id: e.id, to: 'sam@example.com', campaign_id: cold.id });
  assert.equal(sent[0].from, 'Sam from Initech <sam@getinitech.example>');
  // Back to default; then the extra sender may go.
  await run('update_campaign', { campaign_id: cold.id, sender: null });
  assert.equal((await run('save_project', { slug: 'initech', senders: [] })).senders.length, 0);
});

test('list_messages engaged: opened includes emails clicked or complained about since, clicked only those with a click', async () => {
  await run('save_project', { slug: 'engage', name: 'Engage', from_email: 'hi@engage.example' });
  const pid = q.get(`SELECT id FROM projects WHERE slug = 'engage'`)!.id;
  const at = '2026-01-01T00:00:00.000Z';
  const add = (to: string, status: string, opened: string | null, clicked: string | null) =>
    q.run(`INSERT INTO messages (project_id, to_email, subject, html, text, status, created_at, sent_at, opened_at, clicked_at) VALUES (?, ?, 's', '', '', ?, ?, ?, ?, ?)`, pid, to, status, at, at, opened, clicked);
  add('none@example.com', 'delivered', null, null);
  add('open@example.com', 'opened', at, null);
  add('click@example.com', 'clicked', at, at);
  add('complained@example.com', 'complained', at, null);
  const who = async (input: any) => { const r = await run('list_messages', { project: 'engage', ...input }); assert.equal(r.total, r.messages.length); return r.messages.map((m: any) => m.to_email.split('@')[0]).sort(); };
  assert.deepEqual(await who({ engaged: 'opened' }), ['click', 'complained', 'open']);
  assert.deepEqual(await who({ engaged: 'clicked' }), ['click']);
  assert.deepEqual(await who({ status: 'opened' }), ['open']);
  assert.equal((await who({})).length, 4);
  await assert.rejects(run('list_messages', { project: 'engage', engaged: 'nope' }));
});
