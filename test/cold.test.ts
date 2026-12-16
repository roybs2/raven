import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RAVEN_DATA_DIR = mkdtempSync(join(tmpdir(), 'raven-cold-'));
process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_SEND_GAP_MS = '0';
process.env.RAVEN_BASE_URL = 'https://raven.example.test';
process.env.RESEND_API_KEY = '';

const { config } = await import('../src/config.ts');
const { openDb, q, later } = await import('../src/db.ts');
const core = await import('../src/core.ts');
const { runOp } = await import('../src/ops.ts');
const { setTransport } = await import('../src/transport.ts');
const mailboxes = await import('../src/mailboxes.ts');
const { setChecker, setFetcher, pollMailboxes, wantsOptOut } = mailboxes;

const PERSON = { name: 'dashboard', projectId: null, canSend: true, person: true };
const run = (op: string, input: any, actor: any = PERSON) => runOp(actor, op, input) as Promise<any>;

type Sent = Parameters<Parameters<typeof setTransport>[0] & {}>[0];
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
let resendCalls = 0;
const okChecks = [{ key: 'smtp', label: 'SMTP', level: 'ok', detail: 'ok' }, { key: 'imap', label: 'IMAP', level: 'ok', detail: 'ok' }];
const ALL_DAY = { from: '00:00', to: '24:00' };

before(() => {
  openDb(':memory:');
  config.sendMode = 'live';
  globalThis.fetch = (async () => { resendCalls++; throw new Error('network is off in tests'); }) as any;
  setTransport(async (e) => { sent.push(e); return { ok: true, providerId: `prov-${e.messageId}` }; });
  setChecker((async () => okChecks.map((c) => ({ ...c }))) as any);
  setFetcher((async () => { throw new Error('no fetcher'); }) as any);
});
after(() => { globalThis.fetch = realFetch; setTransport(undefined); setChecker(undefined); setFetcher(undefined); });

const msg = (id: number) => q.get('SELECT * FROM messages WHERE id = ?', id)!;
const contact = (slug: string, email: string) => q.get('SELECT c.* FROM contacts c JOIN projects p ON p.id = c.project_id WHERE p.slug = ? AND c.email = ?', slug, email)!;
const enrollment = (campaignId: number, email: string) => q.get('SELECT e.* FROM enrollments e JOIN contacts c ON c.id = e.contact_id WHERE e.campaign_id = ? AND c.email = ?', campaignId, email)!;
const mailbox = (id: number) => q.get('SELECT * FROM mailboxes WHERE id = ?', id)!;
const input = (o: any = {}) => ({ provider: 'other', smtp_host: 'smtp.cold.example', smtp_port: 465, imap_host: 'imap.cold.example', imap_port: 993, password: 'pw-secret', cold: true, accept_responsibility: true, ...o });
let n = 0;
/** Earlier tests' mailboxes are not polled by this one. */
const isolatePolling = () => q.run('UPDATE mailboxes SET imap_host = NULL, imap_port = NULL');

/** A company on Resend (default connection) with a cold mailbox on its own domain. */
async function world() {
  // Each test starts from a quiet system: earlier tests' campaigns and queued mail do not take part.
  q.run(`UPDATE campaigns SET status = 'paused' WHERE status IN ('active', 'sending', 'scheduled')`);
  q.run(`UPDATE messages SET status = 'cancelled' WHERE status = 'queued'`);
  const slug = `co${++n}`;
  await run('save_project', { slug, name: slug, from_email: `hello@${slug}.example`, footer: `${slug}, 1 Main St` });
  const mb = (await run('connect_mailbox', { project: slug, ...input({ email: `sam@cold-${slug}.example`, from_name: 'Sam' }) })).mailbox;
  await run('set_default_connection', { project: slug, mailbox_id: null });
  return { slug, mb: mb.id as number, key: `mailbox-${mb.id}` };
}
async function coldCampaign(w: { slug: string; key: string }, o: any = {}) {
  const e1 = await run('create_email', { project: w.slug, name: 'one', subject: 'Quick question {{first_name | there}}', body: 'Hi {{first_name | there}}, can I show you https://shop.example/demo ?' });
  const e2 = await run('create_email', { project: w.slug, name: 'two', subject: 'Following up {{never_set}}', body: 'Just checking in.' });
  const c = await run('create_campaign', { project: w.slug, name: 'Cold test', kind: 'sequence', channel: 'cold', sender: w.key, window: ALL_DAY, steps: [{ email_id: e1.id }, { email_id: e2.id, delay_minutes: 1440 }], ...o });
  return c;
}
const prospects = (slug: string, emails: string[], source = 'test list') => run('import_prospects', { project: slug, source, rows: emails.map((email) => ({ email, name: email.split('@')[0] })) });
/** Makes a message that went out `ago` ms ago, without sending it. */
function fakeSend(mailboxId: number, ago: number, o: { status?: string; contactId?: number | null; rfc?: string } = {}) {
  const mb = mailbox(mailboxId);
  const at = new Date(Date.now() - ago).toISOString();
  return q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, sent_at, mailbox_id, channel, rfc_message_id) VALUES (?, ?, ?, 's', 'h', 't', ?, ?, ?, ?, 'cold', ?)`,
    mb.project_id, o.contactId ?? null, `fake${Math.random()}@elsewhere.example`, o.status ?? 'sent', at, at, mailboxId, o.rfc ?? null).id;
}
async function start(w: { slug: string; key: string }, emails: string[], o: any = {}) {
  await prospects(w.slug, emails);
  const c = await coldCampaign(w, o);
  await run('enroll', { campaign_id: c.id, emails });
  await run('activate_campaign', { campaign_id: c.id });
  return c;
}
const mail = (o: any = {}) => ({ uid: 1, messageId: `<reply-${Math.random()}@them.example>`, from: 'Dana <dana@example.com>', subject: 'Re: hi', date: new Date().toISOString(), refs: [] as string[], kind: 'reply', text: 'Sounds interesting, tell me more', ...o });
const feed = (mails: any[], seen: any[] = [], only?: number) => setFetcher((async (cfg: any, state: any, wanted: any) => { seen.push({ state, wanted }); return { mails: only === undefined || mailbox(only).email === cfg.email ? mails : [], uidValidity: '7', lastUid: 99 }; }) as any);

test('import_prospects: dry run, import, nobody is changed, bad rows are listed', async () => {
  const w = await world();
  await run('track_event', { project: w.slug, email: 'sub@example.com', event: 'signup', name: 'Sub' });
  await run('save_contact', { project: w.slug, email: 'gone@example.com' });
  await run('set_contact_status', { project: w.slug, email: 'gone@example.com', status: 'unsubscribed' });
  await prospects(w.slug, ['old@example.com']);
  const rows = [
    { email: 'New@Example.com', name: 'New One', country: 'IL', vars: { shop: 'A' }, tags: ['Cabinets'] },
    { email: 'new@example.com' }, // same address again
    { email: 'sub@example.com', name: 'Hijack' },
    { email: 'old@example.com', name: 'Old Renamed', vars: { shop: 'B' }, tags: ['x'] },
    { email: 'nope' },
    { email: 'gone@example.com' },
  ];
  await assert.rejects(run('import_prospects', { project: w.slug, source: '  ', rows }), /source/);
  const dry = await run('import_prospects', { project: w.slug, source: 'directory', rows, dry_run: true });
  assert.deepEqual({ ...dry, invalid: undefined }, { ready: 1, already_subscribers: 1, already_prospects: 1, blocked: 1, duplicates: 1, invalid: undefined, invalid_count: 1 });
  assert.deepEqual(dry.invalid, [{ row: 5, email: 'nope', reason: dry.invalid[0].reason }]);
  assert.equal(q.all('SELECT * FROM contacts WHERE email = ?', 'new@example.com').length, 0); // a dry run writes nothing
  const done = await run('import_prospects', { project: w.slug, source: 'directory', rows });
  assert.equal(done.imported, 1);
  assert.equal(done.ready, undefined);
  const fresh = contact(w.slug, 'new@example.com');
  assert.deepEqual([fresh.kind, fresh.source, fresh.country, fresh.status, fresh.name], ['prospect', 'directory', 'IL', 'subscribed', 'New One']);
  assert.deepEqual(JSON.parse(fresh.tags), ['cabinets']);
  const sub = contact(w.slug, 'sub@example.com');
  assert.deepEqual([sub.kind, sub.name], ['subscriber', 'Sub']); // untouched
  const old = contact(w.slug, 'old@example.com');
  assert.deepEqual([old.name, JSON.parse(old.vars), JSON.parse(old.tags)], ['Old Renamed', { shop: 'B' }, ['x']]);
  assert.equal(contact(w.slug, 'gone@example.com').status, 'unsubscribed');
  assert.equal(contact(w.slug, 'gone@example.com').kind, 'subscriber');
  const many = await run('import_prospects', { project: w.slug, source: 's', rows: Array.from({ length: 60 }, (_, i) => ({ email: `bad${i}` })) });
  assert.equal(many.invalid.length, 50);
  assert.equal(many.invalid_count, 60);
  await assert.rejects(run('import_prospects', { project: w.slug, source: 's', rows: Array.from({ length: 5001 }, (_, i) => ({ email: `a${i}@x.example` })) }), /invalid input/);
  const listed = await run('list_contacts', { project: w.slug, kind: 'prospect' });
  assert.ok(listed.contacts.every((c: any) => c.kind === 'prospect'));
  assert.equal(listed.total, 2); // old and new
});

test('a prospect can never reach Resend, a broadcast or a normal campaign', async () => {
  const w = await world();
  await prospects(w.slug, ['p1@prospects.example', 'p2@prospects.example']);
  await run('track_event', { project: w.slug, email: 's1@example.com', event: 'signup' });
  const e = await run('create_email', { project: w.slug, name: 'e', subject: 'News', body: 'hello' });
  // Broadcast to everyone: subscribers only.
  const b = await run('create_campaign', { project: w.slug, name: 'News', kind: 'broadcast', email_id: e.id, audience: {} });
  assert.equal((await run('get_campaign', { campaign_id: b.id })).audience_size, 1);
  await run('activate_campaign', { campaign_id: b.id });
  assert.equal(core.scheduleDue(), 1);
  assert.deepEqual(q.all('SELECT to_email FROM messages WHERE campaign_id = ?', b.id).map((r) => r.to_email), ['s1@example.com']);
  // A normal sequence takes no prospect, by email or by audience; triggers cannot add them either.
  const seq = await run('create_campaign', { project: w.slug, name: 'Normal', kind: 'sequence', steps: [{ email_id: e.id }] });
  const r = await run('enroll', { campaign_id: seq.id, emails: ['p1@prospects.example'], audience: {} });
  assert.equal(r.wrong_kind, 1); // p1 by email; the audience is subscribers only, so p2 is not even looked at
  assert.equal(r.enrolled, 1); // the subscriber from the audience
  assert.equal(q.all('SELECT * FROM enrollments WHERE campaign_id = ? AND contact_id IN (?, ?)', seq.id, contact(w.slug, 'p1@prospects.example').id, contact(w.slug, 'p2@prospects.example').id).length, 0);
  // A prospect's queued normal message, however it got there, is cancelled before anything is sent.
  sent.length = 0;
  const p1 = contact(w.slug, 'p1@prospects.example');
  const normal = q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, channel) VALUES (?, ?, ?, 's', 'h', 't', 'queued', ?, 'normal')`, p1.project_id, p1.id, p1.email, new Date().toISOString()).id;
  // ...and a cold one with no mailbox is failed, not sent through Resend.
  const noBox = q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, channel) VALUES (?, ?, ?, 's', 'h', 't', 'queued', ?, 'cold')`, p1.project_id, p1.id, p1.email, new Date().toISOString()).id;
  // ...and a cold one for a subscriber is cancelled too.
  const s1 = contact(w.slug, 's1@example.com');
  const wrong = q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, channel, mailbox_id) VALUES (?, ?, ?, 's', 'h', 't', 'queued', ?, 'cold', ?)`, s1.project_id, s1.id, s1.email, new Date().toISOString(), w.mb).id;
  sent.length = 0;
  await core.sendQueued();
  assert.equal(msg(normal).status, 'cancelled');
  assert.equal(msg(noBox).status, 'failed');
  assert.equal(msg(wrong).status, 'cancelled');
  assert.ok(!sent.some((s) => s.to.endsWith('prospects.example')));
  assert.ok(!sent.some((s) => s.to === 's1@example.com' && s.mailbox)); // only the broadcast, by Resend
  // An enrollment of the wrong kind that got into the table is stopped, not sent.
  const cold = await coldCampaign(w);
  await run('activate_campaign', { campaign_id: cold.id });
  q.run(`INSERT INTO enrollments (campaign_id, contact_id, step_index, next_run_at, step_due_at, status, created_at, updated_at) VALUES (?, ?, 0, ?, ?, 'active', 'x', 'x')`, cold.id, s1.id, later(-1), later(-1));
  sent.length = 0;
  core.scheduleDue();
  assert.equal(enrollment(cold.id, 's1@example.com').status, 'stopped');
  assert.equal(q.all('SELECT * FROM messages WHERE campaign_id = ?', cold.id).length, 0);
  // A cold campaign whose sender somehow became a Resend sender waits; nothing is queued, nothing goes to Resend.
  await run('enroll', { campaign_id: cold.id, emails: ['p2@prospects.example'] });
  q.run('UPDATE campaigns SET sender = NULL WHERE id = ?', cold.id);
  assert.equal(core.scheduleDue(), 0);
  assert.equal(enrollment(cold.id, 'p2@prospects.example').note, 'waiting for the mailbox');
  assert.equal(resendCalls, 0);
  await assert.rejects(run('create_trigger', { project: w.slug, event: 'signup', action: 'enroll', campaign_id: cold.id }), /cold/);
});

test('cold campaigns: only sequences, a default working-hours window, strict start rules, channel never changes', async () => {
  const w = await world();
  await assert.rejects(run('create_campaign', { project: w.slug, name: 'b', kind: 'broadcast', channel: 'cold' }), /sequence/);
  const e = await run('create_email', { project: w.slug, name: 'e', subject: 's', body: 'b' });
  const draft = await run('create_campaign', { project: w.slug, name: 'Draft', kind: 'sequence', channel: 'cold' }); // no sender, no steps: fine as a draft
  assert.equal(draft.channel, 'cold');
  assert.deepEqual(draft.window, { from: '09:00', to: '16:30', timezone: 'contact', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
  assert.ok(draft.cold_problems.length >= 2);
  await assert.rejects(run('activate_campaign', { campaign_id: draft.id }), /no emails/);
  await run('update_campaign', { campaign_id: draft.id, steps: [{ email_id: e.id }], channel: 'normal' } as any);
  assert.equal((await run('get_campaign', { campaign_id: draft.id })).channel, 'cold');
  // The company has no Resend; its default connection is Resend here, so "default" is not a cold mailbox.
  await assert.rejects(run('activate_campaign', { campaign_id: draft.id }), /mailbox that is set up for cold/);
  await run('update_campaign', { campaign_id: draft.id, sender: w.key });
  await run('save_project', { slug: w.slug, footer: ' ' });
  await assert.rejects(run('activate_campaign', { campaign_id: draft.id }), /footer/);
  await run('save_project', { slug: w.slug, footer: 'Acme, 1 Main St' });
  q.run(`UPDATE mailboxes SET status = 'error', last_error = 'login refused' WHERE id = ?`, w.mb);
  await assert.rejects(run('activate_campaign', { campaign_id: draft.id }), /not working/);
  q.run(`UPDATE mailboxes SET status = 'ok', last_error = NULL, imap_host = NULL, imap_port = NULL WHERE id = ?`, w.mb);
  await assert.rejects(run('activate_campaign', { campaign_id: draft.id }), /IMAP/);
  q.run(`UPDATE mailboxes SET imap_host = 'imap.cold.example', imap_port = 993 WHERE id = ?`, w.mb);
  const normalBox = (await run('connect_mailbox', { project: w.slug, ...input({ email: `plain@${w.slug}-plain.example`, cold: false, accept_responsibility: false }) })).mailbox;
  await assert.rejects(run('update_campaign', { campaign_id: draft.id, sender: `mailbox-${normalBox.id}` }).then(() => run('activate_campaign', { campaign_id: draft.id })), /cold/);
  await run('update_campaign', { campaign_id: draft.id, sender: w.key });
  const active = await run('activate_campaign', { campaign_id: draft.id });
  assert.equal(active.status, 'active');
  assert.deepEqual(active.cold_problems, []);
  // Running: only another cold mailbox may take over. A "default" that is the cold mailbox is fine.
  await assert.rejects(run('update_campaign', { campaign_id: draft.id, sender: `mailbox-${normalBox.id}` }), /cold email/);
  await assert.rejects(run('update_campaign', { campaign_id: draft.id, sender: null }), /cold email/); // default is Resend here
  await run('set_default_connection', { project: w.slug, mailbox_id: w.mb });
  assert.equal((await run('update_campaign', { campaign_id: draft.id, sender: null })).status, 'active');
});

test('pacing: one cold email at a time per mailbox, a 4 to 11 minute gap, shared by every campaign, never a busy loop', async () => {
  const w = await world();
  const emails = ['a@p.example', 'b@p.example', 'c@p.example'];
  const c1 = await start(w, emails);
  const c2 = await start(w, ['d@p.example']);
  const t0 = Date.now();
  assert.equal(core.scheduleDue(), 1); // one message for the whole mailbox, across both campaigns
  const gap = Date.parse(mailbox(w.mb).next_cold_at) - t0;
  assert.ok(gap >= 4 * 60_000 - 1000 && gap <= 11 * 60_000 + 1000, String(gap));
  const waiting = q.all(`SELECT * FROM enrollments WHERE status = 'active' AND note = 'waiting for the mailbox' AND campaign_id IN (?, ?)`, c1.id, c2.id);
  assert.equal(waiting.length, 3);
  assert.ok(waiting.every((e) => Date.parse(e.next_run_at) >= t0 + 60_000 - 1000)); // always moves on by a minute at least
  assert.equal(core.scheduleDue(later(3)), 0);
  // Past the gap, but the first email is still queued: wait again, a minute at least.
  const t1 = Date.now();
  assert.equal(core.scheduleDue(later(12)), 0);
  assert.ok(q.all(`SELECT * FROM enrollments WHERE note = 'waiting for the mailbox' AND campaign_id IN (?, ?)`, c1.id, c2.id).every((e) => Date.parse(e.next_run_at) >= Date.parse(later(12, t1)) + 60_000 - 2000));
  await core.sendQueued();
  assert.equal(core.scheduleDue(later(25)), 1);
  assert.equal(q.all(`SELECT * FROM messages WHERE channel = 'cold' AND mailbox_id = ?`, w.mb).length, 2);
  assert.ok(Date.parse(mailbox(w.mb).next_cold_at) >= Date.parse(later(25)) + 4 * 60_000 - 2000);
  void c1; void c2;
});

test('capacity: 5 a day on a new mailbox, +2 for every earlier day it sent cold email, never above 30', async () => {
  const w = await world();
  const day = 86_400_000;
  assert.equal(core.coldCap(w.mb), 5);
  const fresh = Date.now();
  for (const [days, cap] of [[1, 7], [3, 11], [12, 29], [13, 30], [40, 30]] as const) {
    q.run(`DELETE FROM messages WHERE mailbox_id = ?`, w.mb);
    for (let i = 1; i <= days; i++) fakeSend(w.mb, i * day + 5000);
    assert.equal(core.coldCap(w.mb, fresh), cap, `${days} earlier days`);
  }
  // Two sends on one earlier day are one day.
  q.run(`DELETE FROM messages WHERE mailbox_id = ?`, w.mb);
  fakeSend(w.mb, 2 * day); fakeSend(w.mb, 2 * day + 1000);
  assert.equal(core.coldCap(w.mb), 7);
  // The cap holds over a rolling 24 hours, whatever the campaigns.
  q.run(`DELETE FROM messages WHERE mailbox_id = ?`, w.mb);
  for (let i = 0; i < 5; i++) fakeSend(w.mb, (i + 1) * 3600_000 * 0.01);
  const oldest = new Date(Date.now() - 5 * 3600_000 * 0.01).getTime();
  await start(w, ['x@p.example']);
  assert.equal(core.scheduleDue(), 0);
  const en = enrollment(q.get('SELECT id FROM campaigns ORDER BY id DESC LIMIT 1')!.id, 'x@p.example');
  assert.equal(en.note, 'waiting for the mailbox');
  assert.ok(Math.abs(Date.parse(en.next_run_at) - (oldest + day)) < 60_000 * 2 + 1000, `${en.next_run_at}`);
  // Once the oldest has aged out there is room again.
  assert.equal(core.scheduleDue(later(1441)), 1);
});

test('the first-day cold limit is a setting: the ramp starts from it, and only a person can change it', async () => {
  const w = await world();
  const day = 86_400_000;
  assert.deepEqual(await run('get_settings', {}), { cold_start: 5 });
  const agent = { name: 'agent', projectId: null, canSend: true, person: false };
  await assert.rejects(run('save_settings', { cold_start: 20 }, agent), /only a person/);
  await assert.rejects(run('save_settings', { cold_start: 0 }), /invalid input/);
  assert.deepEqual(await run('save_settings', { cold_start: 20 }), { cold_start: 20 });
  try {
    assert.equal(core.coldCap(w.mb), 20);
    for (const [days, cap] of [[1, 22], [5, 30], [20, 30]] as const) {
      q.run(`DELETE FROM messages WHERE mailbox_id = ?`, w.mb);
      for (let i = 1; i <= days; i++) fakeSend(w.mb, i * day + 5000);
      assert.equal(core.coldCap(w.mb, Date.now()), cap, `${days} earlier days`);
    }
    // A start above 30 is its own ceiling.
    await run('save_settings', { cold_start: 50 });
    assert.equal(core.coldCap(w.mb), 50);
    assert.equal((await run('list_mailboxes', { project: w.slug })).find((m: any) => m.id === w.mb).cold_limit.cap, 50);
  } finally {
    await run('save_settings', { cold_start: 5 });
  }
});

test('a cold thread: later emails reply to the last one under the first subject, in plain format', async () => {
  const w = await world();
  const c = await start(w, ['dana@p.example']);
  sent.length = 0;
  assert.equal(core.scheduleDue(), 1);
  await core.sendQueued();
  const first = sent.at(-1)!;
  assert.equal(first.subject, 'Quick question dana');
  assert.equal(first.inReplyTo, null);
  assert.ok(first.rfcMessageId!.endsWith(`@cold-${w.slug}.example>`));
  assert.equal(first.mailbox!.email, `sam@cold-${w.slug}.example`);
  assert.doesNotMatch(first.html, /max-width:600px/);
  assert.match(first.html, /<p>Hi dana/);
  assert.match(first.html, /Unsubscribe<\/a>/);
  assert.match(first.html, new RegExp(`${w.slug}, 1 Main St`));
  assert.match(first.text, /Unsubscribe: https:\/\/raven\.example\.test\/u\//);
  assert.match(q.get(`SELECT html FROM messages WHERE rfc_message_id = ?`, first.rfcMessageId!)!.html, /utm_source=raven&amp;utm_medium=email&amp;utm_campaign=cold-test&amp;utm_content=email-1|utm_source=raven&utm_medium=email&utm_campaign=cold-test&utm_content=email-1/);
  assert.ok(first.headers['List-Unsubscribe']);
  // Step 2 has a var with no value in its own subject, which is not looked at.
  assert.equal(core.scheduleDue(later(1500)), 1);
  await core.sendQueued();
  const second = sent.at(-1)!;
  assert.equal(second.subject, 'Re: Quick question dana');
  assert.equal(second.inReplyTo, first.rfcMessageId);
  assert.equal(enrollment(c.id, 'dana@p.example').status, 'done');
  assert.equal(q.all(`SELECT * FROM messages WHERE status = 'held' AND campaign_id = ?`, c.id).length, 0);
  // No double "Re:".
  const w2 = await world();
  const e1 = await run('create_email', { project: w2.slug, name: 'a', subject: 'Re: your order', body: 'x' });
  const e2 = await run('create_email', { project: w2.slug, name: 'b', subject: 'ignored', body: 'y' });
  const c2 = await run('create_campaign', { project: w2.slug, name: 'T', kind: 'sequence', channel: 'cold', sender: w2.key, window: ALL_DAY, steps: [{ email_id: e1.id }, { email_id: e2.id }] });
  await prospects(w2.slug, ['z@p.example']);
  await run('enroll', { campaign_id: c2.id, emails: ['z@p.example'] });
  await run('activate_campaign', { campaign_id: c2.id });
  core.scheduleDue();
  await core.sendQueued();
  core.scheduleDue(later(30));
  assert.equal(q.get(`SELECT subject FROM messages WHERE campaign_id = ? ORDER BY id DESC`, c2.id)!.subject, 'Re: your order');
  // The preview shows the same thread.
  const pv = await run('preview_campaign', { campaign_id: c.id });
  assert.equal(pv.steps[1].subject, 'Re: Quick question there');
  assert.equal(pv.steps[1].would_hold, false);
});

test('a cold sequence can continue a thread that began outside Raven', async () => {
  const w = await world();
  await run('import_prospects', { project: w.slug, source: 'old thread', rows: [
    { email: 'old@p.example', name: 'old', vars: { thread_message_id: ' <first.123@elsewhere.example> ' } },
    { email: 'bad@p.example', name: 'bad', vars: { thread_message_id: 'not-an-id' } },
  ] });
  const c = await coldCampaign(w);
  await run('enroll', { campaign_id: c.id, emails: ['old@p.example', 'bad@p.example'] });
  await run('activate_campaign', { campaign_id: c.id });
  sent.length = 0;
  for (let i = 0; i < 2; i++) { core.scheduleDue(later(30 * i)); await core.sendQueued(); }
  const old = sent.find((m) => m.to === 'old@p.example')!;
  assert.equal(old.inReplyTo, '<first.123@elsewhere.example>');
  assert.equal(old.subject, 'Re: Quick question old');
  const bad = sent.find((m) => m.to === 'bad@p.example')!;
  assert.equal(bad.inReplyTo, null); // a value that is not a Message-ID is ignored
  assert.equal(bad.subject, 'Quick question bad');
  // Later emails reply to Raven's own last email, as usual.
  sent.length = 0;
  core.scheduleDue(later(1500)); await core.sendQueued();
  core.scheduleDue(later(1560)); await core.sendQueued();
  const second = sent.find((m) => m.to === 'old@p.example')!;
  assert.equal(second.inReplyTo, old.rfcMessageId);
  assert.equal(second.subject, 'Re: Quick question old');
  // The preview shows the same subjects.
  const pv = await run('preview_campaign', { campaign_id: c.id, contact_email: 'old@p.example' });
  assert.equal(pv.steps[0].subject, 'Re: Quick question old');
  assert.equal(pv.steps[1].subject, 'Re: Quick question old');
});

test('a reply stops the contact\'s cold sequences, is stored once and can be listed and marked', async () => {
  isolatePolling();
  const w = await world();
  const c1 = await start(w, ['dana@example.com', 'amy@example.com']);
  const c2 = await start(w, ['dana@example.com']);
  core.scheduleDue(); await core.sendQueued();
  core.scheduleDue(later(15)); await core.sendQueued();
  core.scheduleDue(later(30)); await core.sendQueued();
  const m1 = q.get(`SELECT * FROM messages WHERE campaign_id = ? AND to_email = 'dana@example.com'`, c1.id) ?? q.get(`SELECT * FROM messages WHERE to_email = 'dana@example.com' AND sent_at IS NOT NULL ORDER BY id`)!;
  assert.ok(m1.sent_at);
  const queuedCold = q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, channel, mailbox_id) VALUES (?, ?, 'dana@example.com', 's', 'h', 't', 'queued', ?, 'cold', ?)`, m1.project_id, m1.contact_id, new Date().toISOString(), w.mb).id;
  const seen: any[] = [];
  const r = mail({ refs: [m1.rfc_message_id], text: 'Sounds interesting, tell me more\n\n> quoted' });
  feed([r], seen);
  assert.equal(await pollMailboxes(), 1);
  assert.equal(seen[0].state.lastUid, null);
  assert.equal(mailbox(w.mb).imap_last_uid, 99);
  assert.equal(mailbox(w.mb).imap_uidvalidity, '7');
  assert.ok(mailbox(w.mb).last_checked_at);
  const rows = q.all('SELECT * FROM replies WHERE mailbox_id = ?', w.mb);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].kind, rows[0].status, rows[0].from_email, rows[0].campaign_id, rows[0].message_id], ['reply', 'new', 'dana@example.com', m1.campaign_id, m1.id]);
  assert.ok(msg(m1.id).replied_at);
  assert.equal(msg(queuedCold).status, 'cancelled');
  for (const camp of [c1, c2]) assert.deepEqual([enrollment(camp.id, 'dana@example.com').status, enrollment(camp.id, 'dana@example.com').note].filter((x) => x === 'replied' || x === 'stopped' || x === 'done').length >= 1, true);
  assert.ok(['stopped', 'done'].includes(enrollment(c2.id, 'dana@example.com').status));
  assert.equal(enrollment(c1.id, 'amy@example.com').status, 'active'); // someone else is untouched
  assert.equal(q.all(`SELECT * FROM events WHERE name = 'raven.replied'`).length, 1);
  assert.equal((await run('get_campaign', { campaign_id: m1.campaign_id })).messages.replied, 1);
  // The same mail again changes nothing.
  q.run(`UPDATE enrollments SET status = 'active' WHERE campaign_id = ? AND contact_id = ?`, c2.id, m1.contact_id);
  await pollMailboxes();
  assert.equal(q.all('SELECT * FROM replies WHERE mailbox_id = ?', w.mb).length, 1);
  assert.equal(seen.length, 1 + 1);
  assert.equal(seen[1].state.lastUid, 99);
  assert.equal(enrollment(c2.id, 'dana@example.com').status, 'active'); // not stopped a second time
  // The filter that decides which mails are fetched in full.
  const wanted = seen[0].wanted;
  assert.equal(wanted({ from: 'x <x@y.example>', refs: [], maybeBounce: true }), true);
  assert.equal(wanted({ from: 'x@y.example', refs: [m1.rfc_message_id], maybeBounce: false }), true);
  assert.equal(wanted({ from: 'Dana <dana@example.com>', refs: [], maybeBounce: false }), true);
  assert.equal(wanted({ from: 'stranger@y.example', refs: ['<other@y.example>'], maybeBounce: false }), false);
  // Listing and marking.
  const list = await run('list_replies', { project: w.slug });
  assert.equal(list.total, 1);
  assert.equal(list.new_count, 1);
  assert.equal(list.replies[0].contact_email, 'dana@example.com');
  assert.equal(list.replies[0].campaign, 'Cold test');
  await run('mark_reply', { reply_id: list.replies[0].id, status: 'interested' });
  assert.equal((await run('list_replies', { project: w.slug })).new_count, 0);
  assert.equal((await run('list_replies', { project: w.slug, status: 'interested' })).total, 1);
  assert.equal((await run('list_replies', { project: w.slug, campaign_id: 999999 })).total, 0);
  await run('mark_reply', { reply_id: list.replies[0].id, status: 'blocked' });
  assert.equal(contact(w.slug, 'dana@example.com').status, 'unsubscribed');
  const scoped = await run('create_api_key', { name: 'other', project: 'nonexistent-never' }).catch(() => null);
  assert.equal(scoped, null);
});

test('a reply that says unsubscribe unsubscribes and blocks; the wording check is strict about the first line', async () => {
  isolatePolling();
  for (const yes of ['unsubscribe', 'Please unsubscribe!', 'STOP', 'stop.', 'remove me', 'Remove me, please.', '\n\n  Unsubscribe me\nThanks, Dana']) assert.equal(wantsOptOut(yes), true, yes);
  for (const no of ['Stop by tomorrow works for me', 'please do not unsubscribe me', 'not interested', 'unsubscribe from what?', '']) assert.equal(wantsOptOut(no), false, no);
  const w = await world();
  await start(w, ['quit@example.com']);
  core.scheduleDue(); await core.sendQueued();
  const m = q.get(`SELECT * FROM messages WHERE to_email = 'quit@example.com'`)!;
  feed([mail({ from: 'quit@example.com', refs: [m.rfc_message_id], text: 'Please unsubscribe.\n\nSent from my phone' })]);
  await pollMailboxes();
  assert.equal(contact(w.slug, 'quit@example.com').status, 'unsubscribed');
  assert.equal(q.get(`SELECT status FROM replies WHERE mailbox_id = ?`, w.mb)!.status, 'blocked');
  assert.equal(q.all(`SELECT * FROM enrollments WHERE status = 'active'`).filter((e) => e.contact_id === m.contact_id).length, 0);
});

test('a human reply to a normal email only ends cold sequences; the normal campaign carries on', async () => {
  isolatePolling();
  const w = await world();
  await run('set_default_connection', { project: w.slug, mailbox_id: w.mb });
  const plain = (await run('connect_mailbox', { project: w.slug, ...input({ email: `news@${w.slug}-news.example`, cold: false, accept_responsibility: false, make_default: true }) })).mailbox;
  const e = await run('create_email', { project: w.slug, name: 'e', subject: 'Welcome', body: 'hi' });
  const c = await run('create_campaign', { project: w.slug, name: 'Welcome', kind: 'sequence', steps: [{ email_id: e.id }, { email_id: e.id, delay_minutes: 60 }] });
  await run('track_event', { project: w.slug, email: 'sue@example.com', event: 'signup' });
  await run('enroll', { campaign_id: c.id, emails: ['sue@example.com'] });
  await run('activate_campaign', { campaign_id: c.id });
  core.scheduleDue(); await core.sendQueued();
  const m = q.get(`SELECT * FROM messages WHERE to_email = 'sue@example.com'`)!;
  assert.equal(m.mailbox_id, plain.id);
  feed([mail({ from: 'sue@example.com', refs: [m.rfc_message_id] })]);
  await pollMailboxes();
  assert.ok(msg(m.id).replied_at);
  assert.equal(enrollment(c.id, 'sue@example.com').status, 'active');
  assert.equal(core.scheduleDue(later(61)), 1);
});

test('out of office: stored as an auto reply, the next cold email moves out by 5 days, nothing stops', async () => {
  isolatePolling();
  const w = await world();
  const c = await start(w, ['away@example.com']);
  core.scheduleDue(); await core.sendQueued();
  const m = q.get(`SELECT * FROM messages WHERE to_email = 'away@example.com'`)!;
  const before = enrollment(c.id, 'away@example.com');
  assert.ok(Date.parse(before.next_run_at) < Date.now() + 2 * 86_400_000);
  feed([mail({ from: 'away@example.com', refs: [m.rfc_message_id], kind: 'auto_reply', subject: 'Out of office' })]);
  await pollMailboxes();
  const after = enrollment(c.id, 'away@example.com');
  assert.equal(after.status, 'active');
  assert.ok(Date.parse(after.next_run_at) >= Date.now() + 5 * 86_400_000 - 5000);
  assert.equal(q.get('SELECT kind FROM replies WHERE mailbox_id = ?', w.mb)!.kind, 'auto_reply');
  assert.equal(msg(m.id).replied_at, null);
  assert.equal((await run('list_replies', { project: w.slug })).new_count, 0);
  assert.equal(q.all(`SELECT * FROM events WHERE name = 'raven.replied' AND contact_id = ?`, m.contact_id).length, 0);
});

test('bounces: matched to this mailbox\'s message, permanent stops everything, temporary only marks the email', async () => {
  isolatePolling();
  const w = await world();
  const other = await world();
  await start(w, ['hard@example.com', 'soft@example.com', 'fallback@example.com']);
  for (let i = 0; i < 3; i++) { core.scheduleDue(later(i * 15)); await core.sendQueued(); }
  const get = (to: string) => q.get('SELECT * FROM messages WHERE to_email = ?', to)!;
  await start(other, ['theirs@example.com']);
  core.scheduleDue(); await core.sendQueued();
  const theirs = q.get(`SELECT * FROM messages WHERE to_email = 'theirs@example.com'`)!;
  const bounce = (o: any) => mail({ kind: 'bounce', from: 'MAILER-DAEMON@x.example', subject: 'Undelivered', bounce: { permanent: true, status: '5.1.1', reason: 'user unknown', originalMessageId: null, recipient: null, ...o } });
  // A bounce that names another mailbox's message does nothing here.
  feed([bounce({ originalMessageId: theirs.rfc_message_id, recipient: 'theirs@example.com' })], [], w.mb);
  await pollMailboxes();
  assert.equal(msg(theirs.id).status, 'sent');
  feed([
    bounce({ originalMessageId: get('hard@example.com').rfc_message_id }),
    bounce({ permanent: false, status: '4.2.2', reason: 'mailbox full', originalMessageId: get('soft@example.com').rfc_message_id }),
    bounce({ recipient: 'FALLBACK@example.com' }),
  ], [], w.mb);
  await pollMailboxes();
  assert.equal(get('hard@example.com').status, 'bounced');
  assert.equal(get('hard@example.com').error, 'user unknown');
  assert.equal(contact(w.slug, 'hard@example.com').status, 'bounced');
  assert.equal(q.all(`SELECT * FROM enrollments WHERE status = 'active' AND contact_id = ?`, contact(w.slug, 'hard@example.com').id).length, 0);
  assert.equal(get('soft@example.com').status, 'bounced');
  assert.equal(contact(w.slug, 'soft@example.com').status, 'subscribed');
  assert.equal(enrollment(q.get('SELECT campaign_id FROM messages WHERE to_email = ?', 'soft@example.com')!.campaign_id, 'soft@example.com').status, 'active');
  assert.equal(get('fallback@example.com').status, 'bounced');
  assert.equal(contact(w.slug, 'fallback@example.com').status, 'bounced');
});

test('auto pause: 3 or more bounces and over 3% of the last 100 cold emails pauses the mailbox\'s cold campaigns', async () => {
  const w = await world();
  const other = await world();
  const c = await start(w, ['m@example.com']);
  const co = await start(other, ['o@example.com']);
  core.scheduleDue(); await core.sendQueued();
  const real = q.get(`SELECT * FROM messages WHERE to_email = 'm@example.com'`)!;
  // 99 earlier sends of which 2 bounced: with this one, 3 of 100 is 3%, not over.
  for (let i = 0; i < 99; i++) fakeSend(w.mb, (i + 2) * 60_000, { status: i < 2 ? 'bounced' : 'sent' });
  core.applyBounce(real, { status: 'bounced', reason: 'user unknown', suppress: true });
  assert.equal(q.get('SELECT status FROM campaigns WHERE id = ?', c.id)!.status, 'active');
  // One more bounced send among them: 4 of 100.
  const extra = fakeSend(w.mb, 120 * 60_000, { status: 'sent' });
  q.run(`UPDATE messages SET status = 'bounced' WHERE id = (SELECT id FROM messages WHERE mailbox_id = ? AND status = 'sent' ORDER BY id LIMIT 1)`, w.mb);
  core.applyBounce(real, { status: 'bounced', reason: 'user unknown', suppress: true });
  assert.equal(q.get('SELECT status FROM campaigns WHERE id = ?', c.id)!.status, 'paused');
  assert.equal(q.get('SELECT status FROM campaigns WHERE id = ?', co.id)!.status, 'active'); // another mailbox's campaigns are not touched
  assert.equal(mailbox(w.mb).status, 'ok');
  assert.match(mailbox(w.mb).last_error, /paused/i);
  assert.equal(q.all(`SELECT * FROM audit WHERE op = 'auto_pause' AND detail LIKE ?`, `%"mailbox_id":${w.mb},%`).length, 1);
  void extra;
  // Fewer than 3 never pauses, however high the rate.
  const x = await world();
  const cx = await start(x, ['q@example.com']);
  core.scheduleDue(); await core.sendQueued();
  const r2 = q.get(`SELECT * FROM messages WHERE to_email = 'q@example.com'`)!;
  fakeSend(x.mb, 60_000, { status: 'bounced' });
  core.applyBounce(r2, { status: 'bounced', reason: 'user unknown', suppress: true });
  assert.equal(q.get('SELECT status FROM campaigns WHERE id = ?', cx.id)!.status, 'active');
});

test('polling: failures are kept apart, only a refused login marks a mailbox, passwords never show, no overlap', async () => {
  isolatePolling();
  const a = await world();
  const b = await world();
  const noImap = await world();
  q.run('UPDATE mailboxes SET imap_host = NULL, imap_port = NULL WHERE id = ?', noImap.mb);
  const called: number[] = [];
  const byEmail: Record<string, any> = {
    [`sam@cold-${a.slug}.example`]: () => { throw Object.assign(new Error('Command failed pw-secret'), { responseText: 'login pw-secret failed' }); },
    [`sam@cold-${b.slug}.example`]: () => ({ mails: [], uidValidity: '3', lastUid: 12 }),
  };
  const make = () => setFetcher((async (cfg: any) => { called.push(cfg.email as any); return byEmail[cfg.email](); }) as any);
  make();
  assert.equal(await pollMailboxes(), 2);
  assert.equal(called.length, 2); // the mailbox without IMAP is not asked
  assert.equal(mailbox(a.mb).status, 'ok');
  assert.match(mailbox(a.mb).last_error, /^IMAP:/);
  assert.ok(!mailbox(a.mb).last_error.includes('pw-secret'));
  assert.equal(mailbox(b.mb).imap_last_uid, 12);
  assert.equal(mailbox(a.mb).imap_last_uid, null);
  // A refused login marks the mailbox and it is left alone afterwards.
  byEmail[`sam@cold-${a.slug}.example`] = () => { throw Object.assign(new Error('Invalid credentials'), { authenticationFailed: true }); };
  called.length = 0;
  await pollMailboxes();
  assert.equal(mailbox(a.mb).status, 'error');
  called.length = 0;
  await pollMailboxes();
  assert.deepEqual(called, [`sam@cold-${b.slug}.example`]);
  // A good check later clears only the IMAP note, never an auto-pause reason.
  q.run(`UPDATE mailboxes SET last_error = 'Cold sequences paused: x' WHERE id = ?`, b.mb);
  await pollMailboxes();
  assert.equal(mailbox(b.mb).last_error, 'Cold sequences paused: x');
  // Never two runs at once.
  let inFlight = 0, maxSeen = 0;
  setFetcher((async () => { inFlight++; maxSeen = Math.max(maxSeen, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight--; return { mails: [], uidValidity: '3', lastUid: 12 }; }) as any);
  const [r1, r2] = await Promise.all([pollMailboxes(), pollMailboxes()]);
  assert.equal(maxSeen, 1);
  assert.deepEqual([r1, r2].sort(), [0, 1]);
  setFetcher((async () => { throw new Error('no fetcher'); }) as any);
});

test('a prospect who signs up becomes a subscriber and their cold sequence stops before triggers run', async () => {
  const w = await world();
  const c = await start(w, ['late@example.com', 'blocked@example.com']);
  await run('set_contact_status', { project: w.slug, email: 'blocked@example.com', status: 'unsubscribed' });
  core.scheduleDue(); await core.sendQueued();
  const queuedCold = q.run(`INSERT INTO messages (project_id, contact_id, to_email, subject, html, text, status, created_at, channel, mailbox_id) VALUES (?, ?, 'late@example.com', 's', 'h', 't', 'queued', ?, 'cold', ?)`, contact(w.slug, 'late@example.com').project_id, contact(w.slug, 'late@example.com').id, new Date().toISOString(), w.mb).id;
  const e = await run('create_email', { project: w.slug, name: 'w', subject: 'Welcome', body: 'hi' });
  const normal = await run('create_campaign', { project: w.slug, name: 'Welcome', kind: 'sequence', steps: [{ email_id: e.id }] });
  await run('create_trigger', { project: w.slug, event: 'signup', action: 'enroll', campaign_id: normal.id });
  await run('activate_campaign', { campaign_id: normal.id });
  const r = await run('track_event', { project: w.slug, email: 'late@example.com', event: 'signup' });
  assert.equal(r.contact.kind, 'subscriber');
  assert.equal(r.triggers[0].result, 'enrolled'); // the trigger saw a subscriber
  assert.equal(enrollment(c.id, 'late@example.com').status, 'stopped');
  assert.equal(enrollment(c.id, 'late@example.com').note, 'became a subscriber');
  assert.equal(msg(queuedCold).status, 'cancelled');
  // Someone who opted out stays opted out, even after their app reports them.
  const r2 = await run('track_event', { project: w.slug, email: 'blocked@example.com', event: 'signup' });
  assert.equal(r2.contact.kind, 'subscriber');
  assert.equal(r2.contact.status, 'unsubscribed');
  assert.equal(r2.triggers[0].result, 'unsubscribed');
  // save_contact: a subscriber cannot be made a prospect; new contacts default to subscriber.
  await assert.rejects(run('save_contact', { project: w.slug, email: 'late@example.com', kind: 'prospect' }), /subscriber/);
  assert.equal((await run('save_contact', { project: w.slug, email: 'plain@example.com' })).kind, 'subscriber');
  await assert.rejects(run('save_contact', { project: w.slug, email: 'pros@example.com', kind: 'prospect' }), /import_prospects/);
  await prospects(w.slug, ['pros@example.com']);
  assert.equal((await run('save_contact', { project: w.slug, email: 'pros@example.com', name: 'Keeps kind' })).kind, 'prospect');
});

test('enrolling: a cold sequence takes imported prospects only and never creates contacts', async () => {
  const w = await world();
  const c = await coldCampaign(w);
  await prospects(w.slug, ['in@p.example']);
  await run('track_event', { project: w.slug, email: 'sub@example.com', event: 'x' });
  const r = await run('enroll', { campaign_id: c.id, emails: ['in@p.example', 'sub@example.com', 'stranger@example.com'] });
  assert.deepEqual(r, { enrolled: 1, already: 0, unsubscribed: 0, wrong_kind: 1, unknown: 1 });
  assert.equal(q.all('SELECT * FROM contacts WHERE email = ?', 'stranger@example.com').length, 0);
  const byAudience = await run('enroll', { campaign_id: c.id, audience: {} });
  assert.equal(byAudience.already, 1);
  assert.equal(byAudience.wrong_kind, 0); // subscribers are not even looked at
});

test('cold email has its own cap: the server-wide cap neither counts nor blocks it, a company cap does', async () => {
  const w = await world();
  const normalW = await world();
  await run('set_default_connection', { project: normalW.slug, mailbox_id: null });
  await start(w, ['cap1@p.example']);
  const e = await run('create_email', { project: normalW.slug, name: 'e', subject: 's', body: 'b' });
  const nc = await run('create_campaign', { project: normalW.slug, name: 'N', kind: 'sequence', steps: [{ email_id: e.id }] });
  for (const addr of ['n1@example.com', 'n2@example.com']) await run('track_event', { project: normalW.slug, email: addr, event: 'x' });
  await run('enroll', { campaign_id: nc.id, emails: ['n1@example.com', 'n2@example.com'] });
  await run('activate_campaign', { campaign_id: nc.id });
  const was = config.dailyCap;
  config.dailyCap = 1;
  try {
    q.run('DELETE FROM messages WHERE sent_at IS NOT NULL'); // a clean 24 hours
    core.scheduleDue();
    sent.length = 0;
    await core.sendQueued();
    assert.equal(sent.filter((s) => !s.mailbox).length, 1); // the global cap of 1 held the second normal email back
    assert.equal(sent.filter((s) => s.mailbox).length, 1); // but the cold one went
    assert.equal(core.sendLimits().global.used, 1); // and does not count in it
    // Cold goes on while the global cap is spent.
    await start(w, ['cap2@p.example']);
    core.scheduleDue(later(15));
    sent.length = 0;
    await core.sendQueued();
    assert.equal(sent.filter((s) => s.mailbox).length, 1);
    // A company's own daily cap counts everything, cold included.
    await run('save_project', { slug: w.slug, daily_cap: 1 });
    await start(w, ['cap3@p.example']);
    core.scheduleDue(later(30));
    sent.length = 0;
    await core.sendQueued();
    assert.equal(sent.length, 0);
    assert.equal(q.get(`SELECT status FROM messages WHERE to_email = 'cap3@p.example'`)!.status, 'queued');
  } finally {
    config.dailyCap = was;
  }
});

test('an opt-out survives deleting the contact, and a key cannot undo it', async () => {
  const w = await world();
  await prospects(w.slug, ['gone@example.com']);
  await run('set_contact_status', { project: w.slug, email: 'gone@example.com', status: 'unsubscribed' });
  const key = { name: 'key:agent', projectId: null, canSend: true };
  await assert.rejects(run('set_contact_status', { project: w.slug, email: 'gone@example.com', status: 'subscribed' }, key), /stays blocked/);
  await run('delete_contact', { project: w.slug, email: 'gone@example.com' });
  const r = await prospects(w.slug, ['gone@example.com', 'fresh@example.com']);
  assert.equal(r.blocked, 1);
  assert.equal(r.imported, 1);
  assert.equal(contact(w.slug, 'gone@example.com'), undefined);
  assert.doesNotMatch(JSON.stringify(q.all('SELECT * FROM suppressed')), /gone@/);
});

test('deleting a contact cancels what was still queued for them', async () => {
  const w = await world();
  await run('connect_mailbox', { project: w.slug, ...input({ email: `cancel@cold-${w.slug}.example` }) });
  const c = await start(w, ['bye@example.com']);
  core.scheduleDue();
  const m = q.get(`SELECT id FROM messages WHERE campaign_id = ? AND status = 'queued'`, c.id)!;
  await run('delete_contact', { project: w.slug, email: 'bye@example.com' });
  const before = sent.length;
  await core.sendQueued();
  assert.equal(msg(m.id).status, 'cancelled');
  assert.equal(sent.length, before);
});

test('a cold mailbox cannot send replies somewhere Raven does not read', async () => {
  const w = await world();
  await assert.rejects(run('connect_mailbox', { project: w.slug, ...input({ email: `x@cold-${w.slug}.example`, reply_to: 'other@example.com' }) }), /reply-to/);
});

test('polling: a login refused by the real fetcher (wrapped error) marks the mailbox as not working', async () => {
  isolatePolling();
  const w = await world();
  setFetcher((async () => { throw Object.assign(new Error('login refused by imap.cold.example'), { authFailed: true }); }) as any);
  await pollMailboxes();
  assert.equal(mailbox(w.mb).status, 'error');
  assert.match(mailbox(w.mb).last_error, /login refused/);
});

test('the domain warning stays when the cold mailbox is also the default sender', async () => {
  const w = await world();
  await run('set_default_connection', { project: w.slug, mailbox_id: w.mb });
  const r = await run('test_mailbox', { project: w.slug, mailbox_id: w.mb });
  assert.equal(r.checks.find((c: any) => c.key === 'domain').level, 'warn');
});

test('editing a mailbox can clear the name, reply-to and IMAP', async () => {
  const w = await world();
  const base = input({ cold: false, email: `n@mail-${w.slug}.example`, from_name: 'Old', reply_to: 'old@example.com' });
  const m = (await run('connect_mailbox', { project: w.slug, ...base })).mailbox;
  const r = (await run('connect_mailbox', { project: w.slug, mailbox_id: m.id, password: 'pw-secret', from_name: '', reply_to: '', imap_host: null, imap_port: null })).mailbox;
  assert.deepEqual([r.from_name, r.reply_to, r.imap_host], ['', '', null]);
});
