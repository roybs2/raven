import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { actorForKey, handleResendEvent, publicFile, RavenError, recordEngagement, tick, unsubscribeContact, type Actor } from './core.ts';
import { pollMailboxes } from './mailboxes.ts';
import { readClick, readOpenToken } from './tracking.ts';
import { webhookSecretFor } from './connect.ts';
import { readSessionCookie, readUnsubscribeToken, safeEqual, sessionCookie, verifySvix } from './crypto.ts';
import { escapeHtml } from './render.ts';
import { describeOps, onWrite, runOp } from './ops.ts';
import { handleMcp } from './mcp.ts';

const ADMIN: Actor = { name: 'dashboard', projectId: null, canSend: true, person: true };

// A 1x1 transparent GIF.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const publicDir = join(import.meta.dirname, '..', 'public');

function actorFrom(c: Context): Actor | null {
  const auth = c.req.header('authorization');
  if (auth?.startsWith('Bearer ')) return actorForKey(auth.slice(7).trim());
  // The dashboard: session cookie plus a custom header, which a cross-site form cannot send.
  if (readSessionCookie(getCookie(c, 'raven_session')) && c.req.header('x-raven') === '1') return ADMIN;
  return null;
}

const page = (title: string, body: string) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:440px;margin:15vh auto;padding:0 20px;color:#1f2328;line-height:1.5}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#1f2328;color:#fff;cursor:pointer}input{font:inherit;padding:10px;border:1px solid #ccc;border-radius:8px;width:100%;box-sizing:border-box;margin:8px 0}</style></head><body>${body}</body></html>`;

export function createApp() {
  const app = new Hono();

  app.onError((err, c) => {
    const status = err instanceof RavenError ? err.status : 500;
    if (status === 500) console.error('[raven]', err);
    return c.json({ ok: false, error: err.message }, status as any);
  });

  app.get('/health', (c) => c.json({ ok: true, send_mode: config.sendMode }));

  // ----- agents and apps -----
  app.get('/api', (c) => c.json({ ok: true, ops: describeOps(), usage: 'POST /api/<op> with a JSON body and Authorization: Bearer <key>' }));
  app.post('/api/:op', async (c) => {
    const actor = actorFrom(c);
    if (!actor) return c.json({ ok: false, error: 'unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await runOp(actor, c.req.param('op')!, body);
    return c.json({ ok: true, result });
  });
  app.all('/mcp', async (c) => {
    const actor = actorFrom(c);
    if (!actor) return c.json({ jsonrpc: '2.0', error: { code: -32001, message: 'unauthorized' }, id: null }, 401);
    return handleMcp(c.req.raw, actor);
  });

  // ----- dashboard login -----
  app.post('/login', async (c) => {
    const form = await c.req.parseBody();
    if (!config.adminPassword || !safeEqual(String(form.password ?? ''), config.adminPassword)) return c.redirect('/?login=failed');
    setCookie(c, 'raven_session', sessionCookie(), { httpOnly: true, sameSite: 'Strict', secure: config.baseUrl.startsWith('https'), path: '/', maxAge: 30 * 86400 });
    return c.redirect('/');
  });
  app.post('/logout', (c) => { deleteCookie(c, 'raven_session', { path: '/' }); return c.redirect('/'); });
  app.get('/session', (c) => c.json({ ok: readSessionCookie(getCookie(c, 'raven_session')), send_mode: config.sendMode }));

  // ----- recipients -----
  app.get('/u/:token', (c) => {
    if (c.req.param('token') === 'preview') return c.html(page('Unsubscribe', '<p>This is the unsubscribe link of a test email.</p>'));
    const ok = readUnsubscribeToken(c.req.param('token')!) !== null;
    if (!ok) return c.html(page('Unsubscribe', '<p>This link is not valid.</p>'), 404);
    return c.html(page('Unsubscribe', `<h2>Unsubscribe</h2><p>Stop getting these emails?</p><form method="post"><button>Unsubscribe</button></form>`));
  });
  app.post('/u/:token', (c) => {
    const id = readUnsubscribeToken(c.req.param('token')!);
    const project = id !== null ? unsubscribeContact(id) : null;
    if (!project) return c.html(page('Unsubscribe', '<p>This link is not valid.</p>'), 404);
    return c.html(page('Unsubscribed', `<h2>You're unsubscribed</h2><p>You won't get more of these emails from ${escapeHtml(project.name)}.</p>`));
  });
  app.get('/f/:id/:key/:name?', (c) => {
    const f = publicFile(Number(c.req.param('id')), c.req.param('key')!);
    if (!f) return c.text('Not found', 404);
    // Only PDFs and plain images open in the browser: an uploaded HTML or SVG file must not run on the dashboard's origin.
    const inline = /^(application\/pdf|image\/(png|jpeg|gif|webp))$/.test(f.row.content_type);
    return new Response(new Uint8Array(f.data), { headers: { 'Content-Type': f.row.content_type, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${f.row.filename.replace(/"/g, '')}"` } });
  });

  // ----- open and click tracking (SMTP mail) -----
  // A bad token still gets the picture, so a mail never shows a broken image. HEAD (link checkers, previews) counts nothing.
  app.get('/o/:token', (c) => {
    const id = readOpenToken(c.req.param('token')!.replace(/\.gif$/, ''));
    if (id !== null && c.req.method !== 'HEAD') recordEngagement(id, 'open');
    return new Response(new Uint8Array(PIXEL), { headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0', 'Content-Length': String(PIXEL.length) } });
  });
  app.get('/c/:token', (c) => {
    const hit = readClick(c.req.param('token')!, c.req.query('u') ?? '');
    if (!hit) return c.html(page('Link', '<p>This link is not valid.</p>'), 404);
    if (c.req.method !== 'HEAD') recordEngagement(hit.messageId, 'click');
    return new Response(null, { status: 302, headers: { Location: hit.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  });

  // ----- Resend webhooks -----
  // /webhooks/resend: the server's Resend account. /webhooks/resend/<company>: a company's own account.
  app.post('/webhooks/resend/:project?', async (c) => {
    const slug = c.req.param('project');
    const own = slug ? webhookSecretFor(slug) : null;
    const secret = slug ? own?.secret : config.resendWebhookSecret;
    if (!secret) {
      console.error(`[raven] Resend webhook refused: no signing secret ${slug ? 'saved for this company' : '(RESEND_WEBHOOK_SECRET is not set)'}, so delivery stats are not recorded`);
      return c.json({ ok: false, error: 'webhook secret not configured' }, 503);
    }
    const body = await c.req.text();
    const ok = verifySvix(body, { id: c.req.header('svix-id'), timestamp: c.req.header('svix-timestamp'), signature: c.req.header('svix-signature') }, secret);
    if (!ok) {
      console.warn('[raven] Resend webhook refused: bad signature');
      return c.json({ ok: false, error: 'bad signature' }, 401);
    }
    let evt: any;
    try { evt = JSON.parse(body); } catch { return c.json({ ok: false, error: 'bad JSON' }, 400); }
    return c.json(handleResendEvent(evt, c.req.header('svix-id'), own?.projectId));
  });

  // ----- dashboard files -----
  const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8' };
  app.get('/', (c) => c.html(readFileSync(join(publicDir, 'index.html'), 'utf8')));
  app.get('/static/:file', (c) => {
    const file = c.req.param('file')!;
    if (!/^[\w.-]+$/.test(file)) return c.text('Not found', 404);
    try {
      return new Response(readFileSync(join(publicDir, file)), { headers: { 'Content-Type': types[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' } });
    } catch { return c.text('Not found', 404); }
  });

  return app;
}

if (import.meta.main) {
  openDb();
  if (!config.adminPassword) console.warn('[raven] RAVEN_ADMIN_PASSWORD is not set: the dashboard login is disabled');
  if (!config.resendWebhookSecret && config.resendApiKey && config.live) console.warn('[raven] RESEND_WEBHOOK_SECRET is not set: companies using RESEND_API_KEY get no deliveries, opens, clicks, bounces or complaints');
  if (!process.env.RAVEN_SECRET) console.warn(`[raven] RAVEN_SECRET is not set: using the generated one in ${join(config.dataDir, 'secret')}. Back it up with the data`);
  const app = createApp();
  serve({ fetch: app.fetch, port: config.port }, (info) => console.log(`[raven] listening on :${info.port} (send mode: ${config.sendMode})`));
  setInterval(tick, config.workerIntervalMs);
  // Replies and bounces for SMTP mailboxes. Live mode only: pollMailboxes does nothing otherwise, and never overlaps itself.
  if (config.live) setInterval(() => void pollMailboxes().catch((e) => console.error('[raven] mailbox poll failed', e)), 120_000);
  onWrite(() => setTimeout(tick, 100));
  void tick();
}
