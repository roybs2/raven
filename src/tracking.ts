// Open/click tracking and UTM tagging. Pure functions, no database.
import { config } from './config.ts';
import { safeEqual, sign } from './crypto.ts';

export interface Utm { on: boolean; source: string; medium: string; campaign?: string; content?: string }
export interface Tracking { opens: boolean; clicks: boolean; utm: Utm }
export interface TrackingInput {
  opens?: boolean;
  clicks?: boolean;
  utm?: { on?: boolean; source?: string; medium?: string; campaign?: string | null; content?: string | null };
}

export const NEW_TRACKING: Tracking = { opens: true, clicks: true, utm: { on: true, source: 'raven', medium: 'email' } };
// Rows saved before this feature: nothing about their links changes.
export const OLD_TRACKING: Tracking = { opens: true, clicks: true, utm: { on: false, source: 'raven', medium: 'email' } };

const MAX = 100;
const text = (v: unknown, what: string) => {
  if (typeof v !== 'string') throw new Error(`${what} must be text`);
  return v.trim().slice(0, MAX).trim();
};

export function cleanTracking(input: TrackingInput, base: Tracking): Tracking {
  const i = input ?? {};
  const u = i.utm ?? {};
  const utm: Utm = { ...base.utm };
  if (u.on !== undefined) utm.on = !!u.on;
  if (u.source !== undefined) utm.source = text(u.source, 'utm source');
  if (u.medium !== undefined) utm.medium = text(u.medium, 'utm medium');
  if (!utm.source) throw new Error('utm source cannot be empty');
  if (!utm.medium) throw new Error('utm medium cannot be empty');
  for (const k of ['campaign', 'content'] as const) {
    if (u[k] === undefined) continue;
    const v = u[k] === null ? '' : text(u[k], `utm ${k}`);
    if (v) utm[k] = v; else delete utm[k]; // empty or null = automatic again
  }
  return { opens: i.opens === undefined ? base.opens : !!i.opens, clicks: i.clicks === undefined ? base.clicks : !!i.clicks, utm };
}

export function slugForUtm(name: string): string {
  return String(name).toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+/, '').slice(0, 60).replace(/-+$/, '');
}

export function utmParams(t: Tracking, c: { id: number; name: string }, step: number, variant: number | null): Record<string, string> | null {
  if (!t.utm.on) return null;
  const content = t.utm.content ? t.utm.content.split('{n}').join(String(step)) : `email-${step}`;
  return {
    utm_source: t.utm.source,
    utm_medium: t.utm.medium,
    utm_campaign: t.utm.campaign || slugForUtm(c.name) || `campaign-${c.id}`,
    utm_content: content + (variant != null ? `-v${variant}` : ''),
  };
}

const HTTP = /^https?:\/\//i;
const MAX_URL_BYTES = 6000; // 8000 characters as base64url
const SIGNED = new Set(['x-amz-signature', 'signature', 'sig', 'x-goog-signature', 'x-amz-credential']);

export function tagUrl(url: string, params: Record<string, string>): string {
  if (!HTTP.test(url)) return url;
  const hash = url.indexOf('#');
  const main = hash < 0 ? url : url.slice(0, hash);
  const frag = hash < 0 ? '' : url.slice(hash);
  const qi = main.indexOf('?');
  const query = qi < 0 ? '' : main.slice(qi + 1);
  for (const pair of query.split('&')) {
    let name = pair.split('=')[0];
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    name = name.toLowerCase();
    if (name.startsWith('utm_') || SIGNED.has(name)) return url;
  }
  const add = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  if (!add) return url;
  const sep = qi < 0 ? '?' : query === '' || main.endsWith('&') ? '' : '&';
  return main + sep + add + frag;
}

// ---- HTML scanning: a small hand-written scanner, linear time ----

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeAttr(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,5}));/g, (m, d, x, n) => {
    if (n) return NAMED[n.toLowerCase()] ?? m;
    const cp = d ? Number(d) : parseInt(x, 16);
    try { return String.fromCodePoint(cp); } catch { return m; }
  });
}
const encodeAttr = (s: string, q: string) => s.replace(/&/g, '&amp;').split(q).join(q === '"' ? '&quot;' : '&#39;');

const WS = /\s/;
const isNameEnd = (c: string) => WS.test(c) || c === '=' || c === '>' || c === '/';

/** Calls fn(decodedUrl) for the first href of every <a> and <area>; a string result replaces it. */
function mapHrefs(html: string, fn: (url: string) => string): string {
  let out = '';
  let pos = 0;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const e = html.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    const raw = /^<(script|style|textarea)(?=[\s/>])/i.exec(html.slice(lt, lt + 12));
    if (raw) {
      const re = new RegExp(`</${raw[1]}\\s*>`, 'ig');
      re.lastIndex = lt + 1;
      const m = re.exec(html);
      i = m ? m.index + m[0].length : n;
      continue;
    }
    const tag = /^<(a|area)(?=[\s/>])/i.exec(html.slice(lt, lt + 8));
    if (!tag) { i = lt + 1; continue; }
    // walk the attributes
    let p = lt + tag[0].length;
    let found: { start: number; end: number; quote: string } | null = null;
    while (p < n) {
      while (p < n && (WS.test(html[p]) || html[p] === '/')) p++;
      if (p >= n || html[p] === '>') break;
      const ns = p;
      while (p < n && !isNameEnd(html[p])) p++;
      if (p === ns) { p++; continue; }
      const name = html.slice(ns, p).toLowerCase();
      while (p < n && WS.test(html[p])) p++;
      if (html[p] !== '=') continue;
      p++;
      while (p < n && WS.test(html[p])) p++;
      let start: number, end: number, quote = '';
      if (html[p] === '"' || html[p] === "'") {
        quote = html[p];
        start = p + 1;
        end = html.indexOf(quote, start);
        if (end < 0) { p = n; break; } // unterminated: leave the rest alone
        p = end + 1;
      } else {
        start = p;
        while (p < n && !WS.test(html[p]) && html[p] !== '>') p++;
        end = p;
      }
      if (name === 'href' && !found) found = { start, end, quote };
    }
    if (found) {
      const original = html.slice(found.start, found.end);
      const res = fn(decodeAttr(original).trim());
      if (res !== decodeAttr(original).trim()) {
        const q = found.quote || '"';
        const val = encodeAttr(res, q);
        out += html.slice(pos, found.quote ? found.start : found.start) + (found.quote ? val : q + val + q);
        pos = found.end;
      }
    }
    i = Math.max(p, lt + 1);
  }
  return out + html.slice(pos);
}

const TEXT_URL = /https?:\/\/[^\s<>"]+/gi;
function mapTextUrls(s: string, fn: (url: string) => string): string {
  return s.replace(TEXT_URL, (m) => {
    let url = m;
    for (;;) {
      const last = url[url.length - 1];
      if (last && '.,;:!?\'"]}*'.includes(last)) url = url.slice(0, -1);
      else if (last === ')' && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
      else break;
    }
    if (!HTTP.test(url)) return m;
    return fn(url) + m.slice(url.length);
  });
}

export function tagLinks(mail: { html: string; text: string }, params: Record<string, string>, opts: { skip: (url: string) => boolean }): { html: string; text: string } {
  const f = (u: string) => (HTTP.test(u) && !opts.skip(u) ? tagUrl(u, params) : u);
  return { html: mapHrefs(mail.html, f), text: mapTextUrls(mail.text, f) };
}

// ---- tokens ----

const idOf = (t: unknown): number | null => {
  if (typeof t !== 'string') return null;
  const id36 = t.split('.')[0];
  if (!/^[0-9a-z]{1,12}$/.test(id36)) return null;
  const id = parseInt(id36, 36);
  return Number.isSafeInteger(id) ? id : null;
};
const makeToken = (id: number, what: string) => `${id.toString(36)}.${sign(what)}`;
const checkToken = (token: unknown, what: (id: number) => string): number | null => {
  const id = idOf(token);
  const sig = (token as string | undefined)?.split('.')[1];
  return id !== null && !!sig && safeEqual(sig, sign(what(id))) ? id : null;
};

export const openUrl = (messageId: number) => `${config.baseUrl}/o/${makeToken(messageId, `open:${messageId}`)}.gif`;
export function clickUrl(messageId: number, url: string): string {
  return `${config.baseUrl}/c/${makeToken(messageId, `click:${messageId}:${url}`)}?u=${Buffer.from(url, 'utf8').toString('base64url')}`;
}

export function readOpenToken(token: string): number | null {
  const t = typeof token === 'string' && token.endsWith('.gif') ? token.slice(0, -4) : token;
  if (typeof t !== 'string' || t.split('.').length !== 2) return null;
  return checkToken(t, (id) => `open:${id}`);
}

export function readClick(token: string, u: string): { messageId: number; url: string } | null {
  if (typeof token !== 'string' || typeof u !== 'string' || u.length > 8192 || token.split('.').length !== 2) return null;
  const url = Buffer.from(u, 'base64url').toString('utf8');
  if (!HTTP.test(url)) return null;
  const messageId = checkToken(token, (id) => `click:${id}:${url}`);
  return messageId === null ? null : { messageId, url };
}

export function trackHtml(html: string, opts: { messageId: number; opens: boolean; clicks: boolean; skip: (url: string) => boolean }): string {
  let out = html;
  // A link too long for readClick is sent untracked rather than broken.
  const fits = (u: string) => Buffer.byteLength(u) <= MAX_URL_BYTES;
  if (opts.clicks) out = mapHrefs(out, (u) => (HTTP.test(u) && fits(u) && !opts.skip(u) ? clickUrl(opts.messageId, u) : u));
  if (opts.opens) {
    const img = `<img src="${openUrl(opts.messageId)}" width="1" height="1" alt="" style="width:1px;height:1px;border:0">`;
    let at = -1;
    for (const m of out.matchAll(/<\/body\s*>/gi)) at = m.index;
    out = at < 0 ? out + img : out.slice(0, at) + img + out.slice(at);
  }
  return out;
}
