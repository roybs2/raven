// Per-company Resend accounts: connect, domains, webhooks, delete. Resend is a fake behind globalThis.fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

process.env.RAVEN_DATA_DIR = mkdtempSync(join(tmpdir(), 'raven-connect-'));
process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_SEND_GAP_MS = '0';
process.env.RAVEN_DAILY_CAP = '0';
process.env.RAVEN_BASE_URL = 'https://raven.example.test';
process.env.RESEND_API_KEY = 're_server_key';
process.env.RESEND_WEBHOOK_SECRET = '';

const { openDb, q } = await import('../src/db.ts');
const { config } = await import('../src/config.ts');
const core = await import('../src/core.ts');
const { runOp } = await import('../src/ops.ts');
const { createApp } = await import('../src/server.ts');

const ADMIN = { name: 'admin', projectId: null, canSend: true };
const run = (op: string, input: any, actor: any = ADMIN) => runOp(actor, op, input) as Promise<any>;

// ---- a small fake Resend ----
interface Call { method: string; path: string; key: string; body: any }
const calls: Call[] = [];
let hookSeq = 0, mailSeq = 0;
const domains = new Map<string, { id: string; name: string; status: string }[]>(); // by key
const hooks = new Map<string, { key: string; secret: string }>(); // by id
const fake = { deleteWebhookFails: false };
const SENDING_ONLY = 're_sending_only';
const GOOD = new Set(['re_full_acme', 're_full_acme_2', 're_full_globex', 're_full_initech', 're_server_key']);
const json = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.host !== 'api.resend.com') throw new Error(`unexpected request to ${url}`);
  const key = String(init.headers?.Authorization ?? '').replace('Bearer ', '');
  const method = init.method ?? 'GET';
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, key, body });
  const p = url.pathname;
  if (!GOOD.has(key) && key !== SENDING_ONLY) return json(401, { name: 'invalid_api_key', message: 'API key is invalid' });
  if (method === 'POST' && p === '/emails') return json(200, { id: `em_${++mailSeq}` });
  if (key === SENDING_ONLY) return json(401, { name: 'restricted_api_key', message: 'This API key is restricted to only send emails' });
  const list = () => domains.get(key) ?? (domains.set(key, []), domains.get(key)!);
  if (method === 'GET' && p === '/domains') return json(200, { data: list(), has_more: false });
  if (method === 'GET' && p.startsWith('/domains/')) {
    const d = list().find((x) => x.id === p.split('/')[2]);
    return d ? json(200, { ...d, records: [{ record: 'SPF', type: 'TXT', name: 'send', value: 'v=spf1', status: d.status }] }) : json(404, { name: 'not_found', message: 'no' });
  }
  if (method === 'POST' && p === '/domains') { const d = { id: `dom_${list().length + 1}_${key}`, name: body.name, status: 'not_started' }; list().push(d); return json(200, d); }
  if (method === 'POST' && /^\/domains\/.+\/verify$/.test(p)) { const d = list().find((x) => x.id === p.split('/')[2])!; d.status = 'pending'; return json(200, {}); }
  if (method === 'POST' && p === '/webhooks') {
    const id = `wh_${++hookSeq}`;
    const secret = 'whsec_' + Buffer.from(`secret-${id}`).toString('base64');
    hooks.set(id, { key, secret });
    return json(200, { id, signing_secret: secret });
  }
  if (method === 'DELETE' && p.startsWith('/webhooks/')) {
    if (fake.deleteWebhookFails) return json(500, { name: 'internal_server_error', message: 'boom' });
    hooks.delete(p.split('/')[2]!);
    return json(200, {});
  }
  return json(404, { name: 'not_found', message: p });
}) as any;

const sentCalls = () => calls.filter((c) => c.method === 'POST' && c.path === '/emails');
const project = (slug: string) => q.get('SELECT * FROM projects WHERE slug = ?', slug)!;
const everything = (v: unknown) => JSON.stringify(v);

before(async () => {
  openDb(':memory:');
  config.sendMode = 'resend';
  for (const [slug, mail] of [['acme', 'hello@acme.example'], ['globex', 'sam@globex.example'], ['initech', 'sam@initech.example']]) {
    await run('save_project', { slug, name: slug, from_email: mail, test_recipients: ['sam@example.com'] });
  }
});
after(() => { globalThis.fetch = realFetch; });

const webhookSecretOf = (slug: string) => hooks.get(project(slug).webhook_id)!.secret;

test('connect with a full key checks the key, creates the webhook and stores its secret', async () => {
  const r = await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme' });
  assert.equal(r.key_source, 'company');
  assert.equal(r.key_access, 'full');
  assert.equal(r.webhook.on, true);
  assert.equal(r.webhook.url, 'https://raven.example.test/webhooks/resend/acme');
  const hook = calls.find((c) => c.method === 'POST' && c.path === '/webhooks' && c.key === 're_full_acme')!;
  assert.equal(hook.body.endpoint, 'https://raven.example.test/webhooks/resend/acme');
  assert.ok(hook.body.events.includes('email.bounced'));
  const row = project('acme');
  assert.ok(row.webhook_id && row.webhook_secret && row.resend_key);
  assert.notEqual(row.webhook_secret, webhookSecretOf('acme')); // stored sealed
  assert.deepEqual(r.warnings, []);
});

test('a sending-only key is accepted as sending_only, without a webhook', async () => {
  const r = await run('connect_email', { project: 'globex', resend_api_key: SENDING_ONLY });
  assert.equal(r.key_access, 'sending_only');
  assert.equal(r.key_source, 'company');
  assert.equal(r.webhook.on, false);
  assert.equal(project('globex').webhook_id, null);
  assert.ok(r.next_steps.some((s: string) => /only send/.test(s)));
  // Its own webhook secret can be supplied by hand.
  const manual = await run('connect_email', { project: 'globex', resend_api_key: SENDING_ONLY, webhook_secret: 'whsec_' + Buffer.from('mine').toString('base64') });
  assert.equal(manual.webhook.on, true);
  assert.equal(project('globex').webhook_id, null);
});

test('a bad key is rejected and nothing is saved', async () => {
  const before = project('initech');
  await assert.rejects(run('connect_email', { project: 'initech', resend_api_key: 're_nope' }), /did not accept/);
  const after = project('initech');
  assert.equal(after.resend_key, null);
  assert.equal(after.webhook_id, null);
  assert.equal(after.webhook_secret, null);
  assert.deepEqual(after, before);
});

test('neither the key nor the webhook secret is ever returned, and the plain key is not stored', async () => {
  const row = project('acme');
  const secrets = [
    're_full_acme', webhookSecretOf('acme'), Buffer.from(webhookSecretOf('acme').replace('whsec_', ''), 'base64').toString(),
    row.resend_key, row.webhook_secret,
  ];
  const outputs = [
    await run('list_projects', {}),
    await run('save_project', { slug: 'acme', footer: 'Acme, 1 Main St' }),
    await run('email_status', { project: 'acme' }),
    await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme' }),
  ];
  for (const out of outputs) for (const s of secrets) assert.ok(!everything(out).includes(s), `leaked ${s.slice(0, 12)}`);
  const listed = (await run('list_projects', {})).find((p: any) => p.slug === 'acme');
  assert.equal(listed.own_resend_key, true);
  assert.ok(!('resend_key' in listed) && !('webhook_secret' in listed));
  // Not in any column of the database in plain text.
  for (const r of q.all('SELECT * FROM projects')) assert.ok(!everything(r).includes('re_full_acme'));
  assert.ok(!everything(q.all('SELECT * FROM audit')).includes('re_full_acme'));
});

test('sends use the company key; companies without one use the server key', async () => {
  await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme' });
  const mk = async (slug: string) => (await run('create_email', { project: slug, name: 'hi', subject: 'Hi', body: 'Hello' })).id;
  const before = sentCalls().length;
  const a = await run('send_test', { email_id: await mk('acme'), to: 'sam@example.com' });
  const i = await run('send_test', { email_id: await mk('initech'), to: 'sam@example.com' });
  assert.equal(a.message.status, 'sent');
  assert.equal(i.message.status, 'sent');
  const [ca, ci] = sentCalls().slice(before);
  assert.equal(ca!.key, 're_full_acme');
  assert.equal(ci!.key, 're_server_key');
});

test('a key that cannot be decrypted fails the send instead of using the server key', async () => {
  await run('save_project', { slug: 'umbrella', name: 'Umbrella', from_email: 'sam@umbrella.example', test_recipients: ['sam@example.com'] });
  await run('connect_email', { project: 'umbrella', resend_api_key: 're_full_acme_2' });
  const id = project('umbrella').id;
  q.run('UPDATE projects SET resend_key = ? WHERE id = ?', 'not-a-sealed-value', id);
  const e = await run('create_email', { project: 'umbrella', name: 'hi', subject: 'Hi', body: 'Hello' });
  const before = sentCalls().length;
  const r = await run('send_test', { email_id: e.id, to: 'sam@example.com' });
  assert.notEqual(r.message.status, 'sent');
  assert.equal(sentCalls().length, before, 'nothing may reach Resend');
  assert.match(String(r.message.error), /no Resend API key/);
  // email_status explains it instead of failing.
  const s = await run('email_status', { project: 'umbrella' });
  assert.equal(s.key_access, 'error');
  assert.equal(s.can_send, false);
  assert.match(s.next_steps[0], /connect the email again/);
});

test('reconnecting removes the old webhook', async () => {
  await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme' });
  const oldId = project('acme').webhook_id;
  assert.ok(hooks.has(oldId));
  const r = await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme_2' });
  assert.deepEqual(r.warnings, []);
  assert.ok(!hooks.has(oldId));
  const del = calls.findLast((c) => c.method === 'DELETE' && c.path === `/webhooks/${oldId}`)!;
  assert.equal(del.key, 're_full_acme'); // the old key removes the old webhook
  assert.ok(project('acme').webhook_id && project('acme').webhook_id !== oldId);
  assert.ok(hooks.has(project('acme').webhook_id));
});

test('disconnect works even when Resend errors', async () => {
  await run('connect_email', { project: 'initech', resend_api_key: 're_full_initech' });
  assert.ok(project('initech').webhook_id);
  fake.deleteWebhookFails = true;
  try {
    const r = await run('disconnect_email', { project: 'initech' });
    assert.equal(r.key_source, 'server');
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /could not be removed/);
  } finally { fake.deleteWebhookFails = false; }
  const row = project('initech');
  assert.deepEqual([row.resend_key, row.webhook_id, row.webhook_secret], [null, null, null]);
});

test('add_domain and verify_domain: happy path, and refusal of a domain no sender uses', async () => {
  await run('connect_email', { project: 'globex', resend_api_key: 're_full_globex' });
  let s = await run('email_status', { project: 'globex' });
  assert.equal(s.domains[0].status, 'not_added');
  assert.ok(s.next_steps.some((x: string) => /add_domain/.test(x)));
  s = await run('add_domain', { project: 'globex' });
  assert.equal(s.domains[0].domain, 'globex.example');
  assert.equal(s.domains[0].status, 'not_started');
  assert.equal(s.domains[0].records[0].type, 'TXT');
  assert.equal(s.can_send, false);
  s = await run('verify_domain', { project: 'globex', domain: 'GLOBEX.example' });
  assert.equal(s.domains[0].status, 'pending');
  assert.ok(calls.some((c) => c.method === 'POST' && /\/verify$/.test(c.path)));
  await assert.rejects(run('add_domain', { project: 'globex', domain: 'other.example' }), /no sender of "globex" uses other.example/);
  await assert.rejects(run('verify_domain', { project: 'globex', domain: 'other.example' }), /no sender/);
  // A company with no key at all cannot manage domains.
  await run('save_project', { slug: 'hooli', name: 'Hooli', from_email: 'sam@hooli.example' });
  const saved = config.resendApiKey;
  config.resendApiKey = '';
  try { await assert.rejects(run('add_domain', { project: 'hooli' }), /connect a Resend API key/); } finally { config.resendApiKey = saved; }
});

// ---- webhooks ----
const post = (slug: string, payload: any, secret: string, o: { sig?: string; id?: string } = {}) => {
  const body = JSON.stringify(payload);
  const id = o.id ?? `msg_${Math.random().toString(36).slice(2)}`, ts = String(Math.floor(Date.now() / 1000));
  const sig = o.sig ?? 'v1,' + createHmac('sha256', Buffer.from(secret.replace('whsec_', ''), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return createApp().request(`/webhooks/resend/${slug}`, { method: 'POST', headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': sig }, body });
};

test('per-company webhook: a webhook signed for one company cannot change another company\'s messages', async () => {
  await run('connect_email', { project: 'acme', resend_api_key: 're_full_acme' });
  await run('connect_email', { project: 'globex', resend_api_key: 're_full_globex' });
  const mk = async (slug: string) => {
    const e = await run('create_email', { project: slug, name: 'w', subject: 'W', body: 'w' });
    const id = (await run('send_test', { email_id: e.id, to: 'sam@example.com' })).message.id;
    return q.get('SELECT * FROM messages WHERE id = ?', id)!;
  };
  const ma = await mk('acme'), mg = await mk('globex');
  const status = (id: number) => q.get('SELECT status FROM messages WHERE id = ?', id)!.status;
  const delivered = (m: any) => ({ type: 'email.delivered', data: { email_id: m.provider_id } });
  assert.equal(status(mg.id), 'sent');

  // acme's own secret, acme's route, globex's message: ignored.
  const cross = await post('acme', delivered(mg), webhookSecretOf('acme'));
  assert.equal(cross.status, 200);
  assert.deepEqual(await cross.json(), { ignored: true });
  assert.equal(status(mg.id), 'sent');
  // acme's secret on globex's route: bad signature.
  assert.equal((await post('globex', delivered(mg), webhookSecretOf('acme'))).status, 401);
  assert.equal(status(mg.id), 'sent');
  // The right secret on the right route works.
  assert.deepEqual(await (await post('acme', delivered(ma), webhookSecretOf('acme'))).json(), { ok: true });
  assert.equal(status(ma.id), 'delivered');
  assert.deepEqual(await (await post('globex', delivered(mg), webhookSecretOf('globex'))).json(), { ok: true });
  assert.equal(status(mg.id), 'delivered');
});

test('webhook: unknown company and bad signature are refused', async () => {
  const body = { type: 'email.delivered', data: { email_id: 'x' } };
  assert.equal((await post('nobody', body, 'whsec_' + Buffer.from('x').toString('base64'))).status, 503);
  assert.equal((await post('acme', body, webhookSecretOf('acme'), { sig: 'v1,AAAA' })).status, 401);
  // A company without its own webhook secret is refused too, never checked against the server secret.
  await run('save_project', { slug: 'pied', name: 'Pied', from_email: 'sam@pied.example' });
  assert.equal((await post('pied', body, 'whsec_' + Buffer.from('x').toString('base64'))).status, 503);
});

// ---- delete_project ----
test('delete_project needs the matching slug, removes everything, and leaves other companies intact', async () => {
  const slug = 'wayne';
  await run('save_project', { slug, name: 'Wayne', from_email: 'sam@wayne.example', test_recipients: ['sam@example.com'] });
  await run('connect_email', { project: slug, resend_api_key: 're_full_acme' });
  const hookId = project(slug).webhook_id;
  const e = await run('create_email', { project: slug, name: 'e', subject: 'E', body: 'e' });
  const camp = await run('create_campaign', { project: slug, name: 'c', kind: 'sequence', steps: [{ email_id: e.id }] });
  await run('create_trigger', { project: slug, event: 'signup', action: 'enroll', campaign_id: camp.id });
  await run('activate_campaign', { campaign_id: camp.id });
  await run('track_event', { project: slug, email: 'dana@example.com', event: 'signup' });
  core.scheduleDue();
  await core.sendQueued();
  const sentMsg = (await run('send_test', { email_id: e.id, to: 'sam@example.com' })).message;
  q.run('INSERT INTO webhook_events (id, type, message_id, created_at) VALUES (?, ?, ?, ?)', 'del_1', 'email.delivered', sentMsg.id, new Date().toISOString());
  const f = await run('upload_file', { project: slug, filename: 'a.pdf', content_type: 'application/pdf', content_base64: Buffer.from('%PDF').toString('base64') });
  const file = join(config.filesDir, String(f.id));
  assert.ok(existsSync(file));
  const { key } = await run('create_api_key', { name: 'wayne-app', project: slug });
  assert.ok(core.actorForKey(key));
  const pid = project(slug).id;

  const snapshot = () => ['contacts', 'emails', 'campaigns', 'steps', 'enrollments', 'messages', 'files', 'events', 'triggers', 'webhook_events', 'api_keys', 'projects']
    .map((t) => [t, q.get(`SELECT COUNT(*) AS n FROM ${t}`)!.n]);

  await assert.rejects(run('delete_project', { project: slug, confirm: 'nope' }), /confirm/);
  await assert.rejects(run('delete_project', { project: slug, confirm: '' }), /confirm/);
  assert.ok(project(slug));

  // A second company, to prove it survives.
  const otherBefore = JSON.stringify([
    q.all('SELECT * FROM contacts WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.all('SELECT * FROM emails WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.all('SELECT * FROM messages WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.get('SELECT * FROM projects WHERE slug = ?', 'acme'),
  ]);
  const totals = Object.fromEntries(snapshot());

  const r = await run('delete_project', { project: slug, confirm: slug });
  assert.deepEqual(r, { deleted: slug, warnings: [] });
  assert.ok(!hooks.has(hookId), 'its webhook is removed from Resend');
  assert.equal(q.get('SELECT 1 AS x FROM projects WHERE slug = ?', slug), undefined);
  for (const t of ['contacts', 'emails', 'campaigns', 'messages', 'files', 'events', 'triggers', 'api_keys']) {
    assert.equal(q.get(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?`, pid)!.n, 0, t);
  }
  assert.equal(q.get('SELECT COUNT(*) AS n FROM steps WHERE campaign_id = ?', camp.id)!.n, 0);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM enrollments WHERE campaign_id = ?', camp.id)!.n, 0);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM webhook_events WHERE id = ?', 'del_1')!.n, 0);
  assert.ok(!existsSync(file));
  assert.equal(core.actorForKey(key), null, 'its API keys stop working');
  assert.ok(totals.projects - 1 === q.get('SELECT COUNT(*) AS n FROM projects')!.n);

  assert.equal(otherBefore, JSON.stringify([
    q.all('SELECT * FROM contacts WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.all('SELECT * FROM emails WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.all('SELECT * FROM messages WHERE project_id = (SELECT id FROM projects WHERE slug = ?)', 'acme'),
    q.get('SELECT * FROM projects WHERE slug = ?', 'acme'),
  ]));
  await assert.rejects(run('delete_project', { project: slug, confirm: slug }), /not found|unknown|no project/i);
});

// ---- permissions ----
test('admin ops are refused for project-scoped keys and keys without send rights', async () => {
  const scoped = { name: 'k1', projectId: project('acme').id, canSend: true };
  const noSend = { name: 'k2', projectId: null, canSend: false };
  const scopedNoSend = { name: 'k3', projectId: project('acme').id, canSend: false };
  const inputs: [string, any][] = [
    ['connect_email', { project: 'acme', resend_api_key: 're_full_acme' }],
    ['disconnect_email', { project: 'acme' }],
    ['add_domain', { project: 'acme' }],
    ['verify_domain', { project: 'acme' }],
    ['delete_project', { project: 'acme', confirm: 'acme' }],
  ];
  const before = calls.length;
  for (const actor of [scoped, noSend, scopedNoSend]) {
    for (const [op, input] of inputs) await assert.rejects(run(op, input, actor), /only the dashboard or an all-companies key with send rights/, `${op} as ${actor.name}`);
  }
  assert.equal(calls.length, before, 'nothing reached Resend');
  assert.ok(project('acme').resend_key);
  // Reading the status of its own company is allowed, but not of another.
  assert.equal((await run('email_status', { project: 'acme' }, scoped)).project, 'acme');
  await assert.rejects(run('email_status', { project: 'globex' }, scoped), /cannot use project/);
});

// ---- files ----
test('uploaded HTML is served as an attachment; PDFs and images stay inline', async () => {
  const up = (filename: string, content_type: string, text: string) =>
    run('upload_file', { project: 'acme', filename, content_type, content_base64: Buffer.from(text).toString('base64') });
  const get = (f: any) => createApp().request(new URL(f.url).pathname);
  const html = await get(await up('page.html', 'text/html', '<script>alert(1)</script>'));
  assert.match(html.headers.get('content-disposition')!, /^attachment; filename="page.html"/);
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  const svg = await get(await up('x.svg', 'image/svg+xml', '<svg onload="alert(1)"/>'));
  assert.match(svg.headers.get('content-disposition')!, /^attachment/);
  const pdf = await get(await up('a.pdf', 'application/pdf', '%PDF'));
  assert.match(pdf.headers.get('content-disposition')!, /^inline/);
  const png = await get(await up('a.png', 'image/png', 'png'));
  assert.match(png.headers.get('content-disposition')!, /^inline/);
});

test('a domain whose tracking or fallback record is missing can still send', async () => {
  const { domainReady } = await import('../src/connect.ts');
  const r = (record: string, type: string, status: string) => ({ record, type, status, name: 'x', value: 'y' });
  const dkim = r('DKIM', 'TXT', 'verified');
  assert.equal(domainReady({ status: 'verified' }), true);
  assert.equal(domainReady({ status: 'partially_failed', records: [dkim, r('SPF', 'CNAME', 'verified'), r('Tracking', 'CNAME', 'failed')] }), true);
  assert.equal(domainReady({ status: 'partially_verified', records: [dkim, r('SPF', 'CNAME', 'verified'), r('SPF', 'CNAME', 'pending')] }), true);
  assert.equal(domainReady({ status: 'partially_verified', records: [dkim, r('SPF', 'TXT', 'verified'), r('SPF', 'MX', 'pending')] }), false);
  assert.equal(domainReady({ status: 'partially_failed', records: [r('DKIM', 'TXT', 'failed'), r('SPF', 'CNAME', 'verified')] }), false);
  assert.equal(domainReady({ status: 'partially_verified', records: [] }), false);
  assert.equal(domainReady({ status: 'pending', records: [dkim, r('SPF', 'CNAME', 'verified')] }), false);
});

test('public URL: RAVEN_BASE_URL wins, then RAVEN_DOMAIN, then localhost', async () => {
  const { baseUrlFrom } = await import('../src/config.ts');
  assert.equal(baseUrlFrom({}), 'http://localhost:8787');
  assert.equal(baseUrlFrom({ PORT: '9000' }), 'http://localhost:9000');
  assert.equal(baseUrlFrom({ RAVEN_DOMAIN: 'raven.example.com' }), 'https://raven.example.com');
  assert.equal(baseUrlFrom({ RAVEN_DOMAIN: 'raven.example.com', RAVEN_BASE_URL: 'https://mail.example.com/' }), 'https://mail.example.com');
});
