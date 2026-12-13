// Sequence rules: conditions, variants, windows, gaps, expiry, exit, caps, preview.
// Times are simulated: scheduleDue(at) treats `at` as "now" (it must be in the future).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.RAVEN_DATA_DIR = mkdtempSync(join(tmpdir(), 'raven-rules-'));
process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_SEND_GAP_MS = '0';
process.env.RAVEN_DAILY_CAP = '0';

const { openDb, q } = await import('../src/db.ts');
const { config } = await import('../src/config.ts');
const core = await import('../src/core.ts');
const { runOp, describeOps } = await import('../src/ops.ts');
const { setTransport } = await import('../src/transport.ts');
const { matches, nextOpen } = await import('../src/rules.ts');

const ADMIN = { name: 'admin', projectId: null, canSend: true };
const run = (op: string, input: any, actor: any = ADMIN) => runOp(actor, op, input) as Promise<any>;

// A fixed point in the future: 00:00 UTC tomorrow (a Monday-or-whatever; tests that need weekdays compute them).
const DAY0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000;
const at = (days: number, hhmm = '00:00') => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(DAY0 + days * 86_400_000 + h * 3_600_000 + m * 60_000).toISOString();
};
const MIN = 60_000;

before(async () => {
  openDb(':memory:');
  setTransport(async (e) => ({ ok: true, providerId: `p-${e.messageId}` }));
});

let n = 0;
/** A fresh project with 4 emails (a, b, c, d) so tests do not share state. */
async function setup() {
  const slug = `p${++n}`;
  await run('save_project', { slug, name: slug, from_email: `x@${slug}.test` });
  const mk = async (name: string) => (await run('create_email', { project: slug, name, subject: `${name} subject`, body: `body ${name}` })).id as number;
  return { slug, a: await mk('a'), b: await mk('b'), c: await mk('c'), d: await mk('d') };
}
const subjects = (slug: string) => q.all(`SELECT m.subject, m.to_email FROM messages m JOIN projects p ON p.id = m.project_id WHERE p.slug = ? AND m.is_test = 0 ORDER BY m.id`, slug).map((r) => r.subject);
async function start(slug: string, steps: any[], extra: any = {}, tags: string[] = [], vars: any = {}, email = 'u@example.com') {
  const c = await run('create_campaign', { project: slug, name: 'seq', kind: 'sequence', steps, ...extra });
  await run('activate_campaign', { campaign_id: c.id });
  await run('save_contact', { project: slug, email, tags, vars });
  await run('enroll', { campaign_id: c.id, emails: [email] });
  // Pin the enrollment to the simulated clock (day 0, 00:00 + first delay), so every time in a test is deterministic.
  const first = c.steps[0].delay_minutes ?? 0;
  const t0 = new Date(DAY0 + first * MIN).toISOString();
  q.run('UPDATE enrollments SET next_run_at = ?, step_due_at = ?, created_at = ? WHERE campaign_id = ?', t0, t0, at(0), c.id);
  return c.id as number;
}
const enrollment = (cid: number) => q.get('SELECT * FROM enrollments WHERE campaign_id = ?', cid)!;

test('conditions: matches() covers tags and vars; empty matches everyone', () => {
  assert.ok(matches({}, [], {}));
  assert.ok(matches(undefined, [], {}));
  assert.ok(matches({ tags_any: ['A', 'b'] }, ['a'], {}));
  assert.ok(!matches({ tags_any: ['x'] }, ['a'], {}));
  assert.ok(matches({ tags_all: ['a', 'b'] }, ['a', 'b'], {}));
  assert.ok(!matches({ tags_all: ['a', 'b'] }, ['a'], {}));
  assert.ok(!matches({ exclude_tags: ['a'] }, ['a'], {}));
  assert.ok(matches({ vars_equals: { channel: 'whatsapp' } }, [], { channel: 'WhatsApp' }));
  assert.ok(!matches({ vars_equals: { channel: 'telegram' } }, [], { channel: 'WhatsApp' }));
  assert.ok(matches({ vars_set: ['guide'] }, [], { guide: 'x' }));
  assert.ok(!matches({ vars_set: ['guide'] }, [], { guide: ' ' }));
});

test('skip_if / only_if: a skipped step moves on, and the next delay counts from when the skipped step was due', async () => {
  const { slug, a, b, c } = await setup();
  const cid = await start(slug, [
    { email_id: a },
    { email_id: b, delay_minutes: 5 * 1440, skip_if: { tags_any: ['used_b'] } },
    { email_id: c, delay_minutes: 3 * 1440, only_if: { tags_all: ['paid'] } },
  ], {}, ['used_b']);
  assert.equal(core.scheduleDue(at(0)), 1); // a goes out
  // Day 5: b is skipped. c is due 3 days after b was due (day 8), not 3 days from now.
  assert.equal(core.scheduleDue(at(5, '06:00')), 0);
  const en = enrollment(cid);
  assert.equal(en.step_index, 2);
  const due = Date.parse(en.next_run_at);
  const aSent = Date.parse(q.get('SELECT created_at FROM messages WHERE campaign_id = ?', cid)!.created_at);
  assert.ok(Math.abs(due - (Date.parse(at(0)) + 8 * 1440 * MIN)) < 5 * MIN, `c due ~day 8, got ${en.next_run_at} (a at ${aSent})`);
  // Day 8: c needs tag "paid"; the contact lacks it, so it is skipped and the sequence ends.
  core.scheduleDue(at(8, '06:00'));
  assert.equal(enrollment(cid).status, 'done');
  assert.deepEqual(subjects(slug), ['a subject']);
  const skipped = q.all(`SELECT data FROM events WHERE name = 'raven.step_skipped'`).map((r) => JSON.parse(r.data).reason);
  assert.ok(skipped.includes('skip_if matched') && skipped.includes('only_if not met'));
});

test('conditions are checked at send time, not at enrollment', async () => {
  const { slug, a, b } = await setup();
  const cid = await start(slug, [{ email_id: a }, { email_id: b, delay_minutes: 1440, skip_if: { tags_any: ['done'] } }]);
  core.scheduleDue(at(0));
  await run('save_contact', { project: slug, email: 'u@example.com', tags: ['done'] }); // after enrollment
  core.scheduleDue(at(1, '01:00'));
  assert.deepEqual(subjects(slug), ['a subject']);
  assert.equal(enrollment(cid).status, 'done');
});

test('a skipped step in a run of skips cascades in one pass', async () => {
  const { slug, a, b, c, d } = await setup();
  const cid = await start(slug, [
    { email_id: a, skip_if: { tags_any: ['t'] } },
    { email_id: b, delay_minutes: 60, skip_if: { tags_any: ['t'] } },
    { email_id: c, delay_minutes: 60, skip_if: { tags_any: ['t'] } },
    { email_id: d, delay_minutes: 60 },
  ], {}, ['t']);
  core.scheduleDue(at(0, '01:30')); // steps 1 and 2 (due 00:00 and 01:00) are skipped; step 3 is due at 02:00
  assert.equal(enrollment(cid).step_index, 2);
  core.scheduleDue(at(0, '10:00')); // the rest cascade in one pass: step 3 skipped (due 02:00), step 4 due 03:00 goes out
  assert.deepEqual(subjects(slug), ['d subject']);
  assert.equal(enrollment(cid).status, 'done');
});

test('variants: the first match wins, default otherwise, no default = skip, add_tags remember the branch', async () => {
  const { slug, a, b, c, d } = await setup();
  const cid = await start(slug, [
    { email_id: a, delay_minutes: 0, variants: [
      { when: { exclude_tags: ['has_order'] }, email_id: b, add_tags: ['welcome_no_order'] },
      { when: { tags_all: ['has_order'], exclude_tags: ['has_team'] }, email_id: c, add_tags: ['welcome_no_team'] },
    ] },
    // Only a tip for people the welcome did not already ask: skip when the welcome covered it.
    { delay_minutes: 60, variants: [{ when: { tags_all: ['has_order'], exclude_tags: ['welcome_no_team'] }, email_id: d }] },
  ], {}, ['has_order']);
  core.scheduleDue(at(0, '10:00'));
  assert.deepEqual(subjects(slug), ['c subject']); // variant 2, not the default a
  assert.ok(q.get('SELECT c.tags FROM contacts c JOIN projects p ON p.id = c.project_id WHERE p.slug = ? AND c.email = ?', slug, 'u@example.com')!.tags.includes('welcome_no_team'));
  core.scheduleDue(at(0, '12:00'));
  assert.deepEqual(subjects(slug), ['c subject']); // second step has no default and nothing matched: skipped
  assert.equal(enrollment(cid).status, 'done');

  // A different contact lands on the first variant, another on the default.
  const cid2 = await start(slug, [{ email_id: a, variants: [{ when: { tags_any: ['vip'] }, email_id: b }] }], {}, [], {}, 'plain@example.com');
  await run('save_contact', { project: slug, email: 'vip@example.com', tags: ['vip'] });
  await run('enroll', { campaign_id: cid2, emails: ['vip@example.com'] });
  core.scheduleDue(at(0, '13:00'));
  const got = q.all(`SELECT to_email, subject FROM messages WHERE campaign_id = ? ORDER BY id`, cid2).map((r) => `${r.to_email}:${r.subject}`);
  assert.deepEqual(got.sort(), ['plain@example.com:a subject', 'vip@example.com:b subject']);
});

test('variants: vars conditions pick the channel email', async () => {
  const { slug, a, b, c } = await setup();
  await start(slug, [{ email_id: a, variants: [{ when: { vars_equals: { channel: 'WhatsApp' } }, email_id: b }, { when: { vars_equals: { channel: 'Telegram' } }, email_id: c }] }], {}, [], { channel: 'Telegram' });
  core.scheduleDue(at(0, '09:00'));
  assert.deepEqual(subjects(slug), ['c subject']);
});

test('variant validation: unreachable variants, foreign emails and missing emails are refused', async () => {
  const { slug, a, b } = await setup();
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ email_id: a, variants: [{ email_id: b }, { when: { tags_any: ['x'] }, email_id: a }] }] }), /never used/);
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ delay_minutes: 1 }] }), /email_id, or variants/);
  const other = await setup();
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ email_id: a, variants: [{ email_id: other.a }] }] }), /another project/);
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ email_id: a }], window: { from: '09:00', to: '09:00' } }), /differ/);
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ email_id: a }], window: { from: '9am', to: '17:00' } }), /HH:MM/);
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'sequence', steps: [{ email_id: a }], window: { from: '09:00', to: '17:00', timezone: 'Mars/Base' } }), /timezone/);
  await assert.rejects(run('create_campaign', { project: slug, name: 'x', kind: 'broadcast', steps: [{ email_id: a, skip_if: { tags_any: ['x'] } }] }), /sequences/);
});

test('an email used only as a variant cannot be deleted, and shows in used_by', async () => {
  const { slug, a, b } = await setup();
  const c = await run('create_campaign', { project: slug, name: 'v', kind: 'sequence', steps: [{ email_id: a, variants: [{ when: { tags_any: ['x'] }, email_id: b }] }] });
  await assert.rejects(run('delete_email', { email_id: b }), /used by a campaign/);
  assert.deepEqual((await run('get_email', { email_id: b })).used_by.map((x: any) => x.id), [c.id]);
});

test('send window: due emails wait until it opens; a step can override with "any"', async () => {
  const { slug, a, b } = await setup();
  const win = { from: '13:00', to: '21:00', timezone: 'UTC' };
  const cid = await start(slug, [{ email_id: a, window: 'any' }, { email_id: b, delay_minutes: 60 }], { window: win });
  assert.equal(core.scheduleDue(at(0, '03:00')), 1); // step 1 ignores the window
  assert.equal(core.scheduleDue(at(0, '05:00')), 0); // step 2 due but window closed
  assert.equal(enrollment(cid).next_run_at, at(0, '13:00'));
  assert.equal(core.scheduleDue(at(0, '12:59')), 0);
  assert.equal(core.scheduleDue(at(0, '13:00')), 1);
  assert.deepEqual(subjects(slug), ['a subject', 'b subject']);
});

test('send window: overnight windows, weekdays and the contact\'s own timezone', async () => {
  const w = { from: '21:00', to: '07:30', timezone: 'UTC' };
  const t = (iso: string) => new Date(`2026-12-16T${iso}:00Z`); // a Wednesday
  assert.equal(nextOpen(w, t('23:00'), 'UTC').toISOString(), t('23:00').toISOString());
  assert.equal(nextOpen(w, t('08:00'), 'UTC').toISOString(), t('21:00').toISOString());
  assert.equal(nextOpen(w, t('07:29'), 'UTC').toISOString(), t('07:29').toISOString());
  const wd = { from: '09:00', to: '10:00', timezone: 'UTC', days: ['mon' as const] };
  assert.equal(nextOpen(wd, t('09:30'), 'UTC').toISOString(), '2026-12-21T09:00:00.000Z'); // Wed -> next Monday
  // New York is UTC-5 in December: 09:00-17:00 there is 14:00-22:00 UTC.
  const ny = { from: '09:00', to: '17:00', timezone: 'America/New_York' };
  assert.equal(nextOpen(ny, t('10:00'), 'America/New_York').toISOString(), t('14:00').toISOString());

  const { slug, a } = await setup();
  const cid = await start(slug, [{ email_id: a }], { window: { from: '09:00', to: '17:00', timezone: 'contact' } }, [], { timezone: 'Asia/Tokyo' });
  core.scheduleDue(at(0, '02:00')); // 11:00 in Tokyo: open
  assert.equal(subjects(slug).length, 1);
  assert.equal(enrollment(cid).status, 'done');
  const s2 = await setup();
  await start(s2.slug, [{ email_id: s2.a }], { window: { from: '09:00', to: '17:00', timezone: 'contact' } }, [], { timezone: 'Not/AZone' });
  core.scheduleDue(at(0, '02:00')); // falls back to UTC: closed
  assert.equal(subjects(s2.slug).length, 0);
});

test('min gap: two emails of one campaign are never closer than the gap, even if delays say so', async () => {
  const { slug, a, b } = await setup();
  const cid = await start(slug, [{ email_id: a }, { email_id: b, delay_minutes: 60 }], { min_gap_minutes: 40 * 60 });
  core.scheduleDue(at(0, '10:00'));
  q.run('UPDATE messages SET created_at = ? WHERE campaign_id = ?', at(0, '10:00'), cid); // the simulated send time
  assert.equal(core.scheduleDue(at(0, '12:00')), 0); // b due after 60 min but gap says 40 h
  const sentAt = Date.parse(at(0, '10:00'));
  assert.ok(Math.abs(Date.parse(enrollment(cid).next_run_at) - (sentAt + 40 * 60 * MIN)) < MIN);
  assert.equal(core.scheduleDue(at(1, '12:00')), 0);
  assert.equal(core.scheduleDue(at(1, '18:00')), 0); // 32 h
  assert.equal(core.scheduleDue(at(2, '03:00')), 1); // 41 h
  assert.deepEqual(subjects(slug), ['a subject', 'b subject']);
});

test('expire_minutes: a step that cannot go out in time is skipped, never sent late', async () => {
  const { slug, a, b, c } = await setup();
  const cid = await start(slug, [
    { email_id: a },
    { email_id: b, delay_minutes: 60, expire_minutes: 120, window: { from: '13:00', to: '14:00', timezone: 'UTC' } },
    { email_id: c, delay_minutes: 60 },
  ]);
  core.scheduleDue(at(0, '08:00')); // a
  // b is due 09:00 and would wait until 13:00, past its 2 hour expiry (11:00): skipped at once, c follows 1 h after b was due.
  core.scheduleDue(at(0, '09:00'));
  assert.equal(enrollment(cid).step_index, 2);
  core.scheduleDue(at(0, '10:30'));
  assert.deepEqual(subjects(slug), ['a subject', 'c subject']);

  // Late catch-up: a worker that was down past the expiry skips as well.
  const s = await setup();
  const c2 = await start(s.slug, [{ email_id: s.a }, { email_id: s.b, delay_minutes: 60, expire_minutes: 30 }]);
  core.scheduleDue(at(0, '08:00'));
  core.scheduleDue(at(0, '20:00'));
  assert.deepEqual(subjects(s.slug), ['a subject']);
  assert.equal(enrollment(c2).status, 'done');
});

test('exit_if stops the sequence when a tag appears, also for an email already queued; max_age_days ends old enrollments', async () => {
  const { slug, a, b, c } = await setup();
  const cid = await start(slug, [{ email_id: a }, { email_id: b, delay_minutes: 1440 }, { email_id: c, delay_minutes: 1440 }], { exit_if: { tags_any: ['customer'] }, max_age_days: 30 });
  core.scheduleDue(at(0, '10:00'));
  await run('save_contact', { project: slug, email: 'u@example.com', tags: ['Customer'] });
  core.scheduleDue(at(1, '11:00'));
  const en = enrollment(cid);
  assert.equal(en.status, 'stopped');
  assert.equal(en.note, 'exit_if matched');
  assert.deepEqual(subjects(slug), ['a subject']);

  // Queued but not yet sent when the tag arrives: cancelled at delivery.
  const s = await setup();
  const c2 = await start(s.slug, [{ email_id: s.a }], { exit_if: { tags_any: ['internal'] } });
  core.scheduleDue(at(0, '10:00'));
  await run('save_contact', { project: s.slug, email: 'u@example.com', tags: ['internal'] });
  await core.sendQueued();
  const m = q.get('SELECT status, error FROM messages WHERE campaign_id = ?', c2)!;
  assert.deepEqual([m.status, m.error], ['cancelled', 'exit_if matched']);

  // Max age.
  const s3 = await setup();
  const c3 = await start(s3.slug, [{ email_id: s3.a }, { email_id: s3.b, delay_minutes: 40 * 1440 }], { max_age_days: 30 });
  core.scheduleDue(at(0, '10:00'));
  core.scheduleDue(at(41, '10:00'));
  assert.equal(enrollment(c3).status, 'stopped');
  assert.match(enrollment(c3).note, /older than 30 days/);
  assert.deepEqual(subjects(s3.slug), ['a subject']);
});

test('daily cap: excess waits, oldest first, per project and global, and frees up as sends age out', async () => {
  await core.sendQueued(); // flush whatever earlier tests left queued
  const { slug, a } = await setup();
  const other = await setup();
  const cap = config.dailyCap;
  try {
    await run('save_project', { slug, daily_cap: 2 });
    const cid = await run('create_campaign', { project: slug, name: 'bc', kind: 'sequence', steps: [{ email_id: a }] });
    await run('activate_campaign', { campaign_id: cid.id });
    for (const e of ['1', '2', '3', '4']) await run('enroll', { campaign_id: cid.id, emails: [`c${e}@example.com`] });
    core.scheduleDue(at(0, '10:00'));
    assert.equal(await core.sendQueued(), 2);
    const sent = q.all(`SELECT to_email FROM messages WHERE campaign_id = ? AND status = 'sent' ORDER BY id`, cid.id).map((r) => r.to_email);
    assert.deepEqual(sent, ['c1@example.com', 'c2@example.com']); // oldest first
    assert.equal(q.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'queued'`, cid.id)!.n, 2);
    assert.equal(await core.sendQueued(), 0);
    const st = await run('stats', { project: slug });
    assert.deepEqual(st.send_limits.project, { limit: 2, used: 2 });
    // Another project is not held up by this one's cap.
    const c2 = await start(other.slug, [{ email_id: other.a }]);
    core.scheduleDue(at(0, '10:00'));
    assert.equal(await core.sendQueued(), 1);
    // 24 hours later the first two sends no longer count.
    q.run(`UPDATE messages SET sent_at = ? WHERE campaign_id = ? AND status = 'sent'`, new Date(Date.now() - 25 * 3600_000).toISOString(), cid.id);
    assert.equal(await core.sendQueued(), 2);
    assert.equal(q.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'queued'`, cid.id)!.n, 0);
    void c2;

    // Global cap over everything.
    config.dailyCap = core.sendLimits().global.used + 1;
    await run('save_project', { slug, daily_cap: null });
    const g = await start(other.slug, [{ email_id: other.a }], {}, [], {}, 'g1@example.com');
    await run('enroll', { campaign_id: g, emails: ['g2@example.com', 'g3@example.com'] });
    core.scheduleDue(at(0, '10:00'));
    assert.equal(await core.sendQueued(), 1);
    assert.equal(await core.sendQueued(), 0);
    assert.equal(q.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'queued'`, g)!.n, 2);
  } finally { config.dailyCap = cap; }
});

test('preview_campaign shows skip/send per step, the variant and tags added by earlier steps', async () => {
  const { slug, a, b, c, d } = await setup();
  const camp = await run('create_campaign', { project: slug, name: 'p', kind: 'sequence', exit_if: { tags_any: ['internal'] }, window: { from: '09:00', to: '17:00', timezone: 'UTC' }, steps: [
    { email_id: a, variants: [{ when: { tags_any: ['vip'] }, email_id: b, add_tags: ['got_vip'] }] },
    { email_id: c, delay_minutes: 1440, skip_if: { tags_any: ['got_vip'] } },
    { email_id: d, delay_minutes: 1440, only_if: { vars_equals: { channel: 'WhatsApp' } } },
  ] });
  const p = await run('preview_campaign', { campaign_id: camp.id, tags: ['vip'], vars: { channel: 'WhatsApp' } });
  assert.deepEqual(p.steps.map((s: any) => [s.action, s.variant ?? s.reason]), [['send', 1], ['skip', 'skip_if matched'], ['send', 'default']]);
  assert.equal(p.steps[0].subject, 'b subject');
  assert.equal(p.steps[0].window.from, '09:00');
  const q2 = await run('preview_campaign', { campaign_id: camp.id, tags: ['internal'] });
  assert.equal(q2.would_exit_immediately, true);
  assert.equal(q2.steps[0].variant, 'default');
  assert.equal(q2.steps[2].action, 'skip');
  // Read-only: nothing queued.
  assert.equal(q.get('SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ?', camp.id)!.n, 0);
});

test('a key without send rights that changes sequence settings pauses a running sequence', async () => {
  const { slug, a } = await setup();
  const cid = await start(slug, [{ email_id: a }]);
  const agent = { name: 'key:agent', projectId: null, canSend: false };
  await run('update_campaign', { campaign_id: cid, min_gap_minutes: 60 }, agent);
  assert.equal(q.get('SELECT status FROM campaigns WHERE id = ?', cid)!.status, 'paused');
  const v = await run('get_campaign', { campaign_id: cid });
  assert.equal(v.min_gap_minutes, 60);
  await run('update_campaign', { campaign_id: cid, min_gap_minutes: null, window: null });
  assert.equal((await run('get_campaign', { campaign_id: cid })).min_gap_minutes, null);
});

test('old campaigns without rules behave exactly as before', async () => {
  const { slug, a, b } = await setup();
  const cid = await start(slug, [{ email_id: a }, { email_id: b, delay_minutes: 1440 }]);
  const view = await run('get_campaign', { campaign_id: cid });
  assert.deepEqual(Object.keys(view.steps[0]).sort(), ['delay_minutes', 'email_id', 'email_name', 'position', 'subject']);
  assert.equal(view.window, null);
  assert.equal(q.get('SELECT rules FROM steps WHERE campaign_id = ? AND position = 0', cid)!.rules, null);
  assert.equal(core.scheduleDue(at(0, '03:00')), 1); // any hour
  assert.equal(core.scheduleDue(at(0, '04:00')), 0);
  assert.equal(core.scheduleDue(at(1, '04:00')), 1);
  assert.deepEqual(subjects(slug), ['a subject', 'b subject']);
  assert.equal(enrollment(cid).status, 'done');
});

test('a live database from before these features upgrades in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raven-upgrade-'));
  const old = join(dir, 'old-db.ts');
  // A database laid out the way production is today (no rules columns).
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const d = new DatabaseSync(process.argv[2]);
    d.exec(\`
      CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, from_email TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '', footer TEXT NOT NULL DEFAULT '', test_recipients TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, senders TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE emails (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, name TEXT NOT NULL, subject TEXT NOT NULL, format TEXT NOT NULL DEFAULT 'text', body TEXT NOT NULL DEFAULT '', attachments TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE campaigns (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', audience TEXT NOT NULL DEFAULT '{}', scheduled_at TEXT, approved_by TEXT, approved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sender TEXT);
      CREATE TABLE steps (id INTEGER PRIMARY KEY, campaign_id INTEGER NOT NULL, position INTEGER NOT NULL, email_id INTEGER NOT NULL, delay_minutes INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE enrollments (id INTEGER PRIMARY KEY, campaign_id INTEGER NOT NULL, contact_id INTEGER NOT NULL, step_index INTEGER NOT NULL DEFAULT 0, next_run_at TEXT, status TEXT NOT NULL DEFAULT 'active', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects (slug, name, from_email, created_at) VALUES ('old', 'Old', 'a@old.test', 'x');
      INSERT INTO emails (project_id, name, subject, body, created_at, updated_at) VALUES (1, 'e', 's', 'b', 'x', 'x');
      INSERT INTO campaigns (project_id, name, kind, status, created_at, updated_at) VALUES (1, 'Welcome', 'sequence', 'paused', 'x', 'x');
      INSERT INTO steps (campaign_id, position, email_id, delay_minutes) VALUES (1, 0, 1, 30);
    \`);
    d.close();`;
  writeFileSync(old, script);
  const dbFile = join(dir, 'raven.db');
  execFileSync('node', [old, dbFile]);
  const check = join(dir, 'check.ts');
  writeFileSync(check, `
    process.env.RAVEN_SEND_MODE = 'log';
    const { openDb, q } = await import(${JSON.stringify(join(import.meta.dirname, '..', 'src', 'db.ts'))});
    const core = await import(${JSON.stringify(join(import.meta.dirname, '..', 'src', 'core.ts'))});
    openDb(process.argv[2]);
    const cols = (t) => q.all('PRAGMA table_info(' + t + ')').map((c) => c.name);
    const camp = core.listCampaigns({ name: 't', projectId: null, canSend: true }, { project: 'old' });
    console.log(JSON.stringify({ steps: cols('steps').includes('rules'), campaigns: cols('campaigns').includes('settings'), enr: cols('enrollments').includes('step_due_at'), cap: cols('projects').includes('daily_cap'), name: camp[0].name, status: camp[0].status, delay: camp[0].steps[0].delay_minutes, window: camp[0].window }));
    openDb(process.argv[2]); // opening twice is harmless
  `);
  const out = JSON.parse(execFileSync('node', [check, dbFile], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  assert.deepEqual(out, { steps: true, campaigns: true, enr: true, cap: true, name: 'Welcome', status: 'paused', delay: 30, window: null });
});

test('ops expose the new fields to MCP / REST with descriptions', () => {
  const ops = describeOps();
  const cc = ops.find((o) => o.name === 'create_campaign')!;
  const props = (cc.input as any).properties;
  for (const k of ['window', 'min_gap_minutes', 'exit_if', 'max_age_days', 'steps']) assert.ok(props[k], k);
  assert.ok(props.window.description);
  const step = props.steps.items.properties;
  for (const k of ['skip_if', 'only_if', 'variants', 'add_tags', 'window', 'expire_minutes']) assert.ok(step[k]?.description, k);
  assert.ok(ops.some((o) => o.name === 'preview_campaign' && o.read_only));
  assert.ok((ops.find((o) => o.name === 'save_project')!.input as any).properties.daily_cap);
});
