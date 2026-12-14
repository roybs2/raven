// Tracking: UTM tagging, link scanning, open/click tokens. Pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RAVEN_DB_PATH = ':memory:';
process.env.RAVEN_BASE_URL = 'https://raven.example.test';

const T = await import('../src/tracking.ts');
const P = { utm_source: 'raven', utm_medium: 'email', utm_campaign: 'welcome', utm_content: 'email-1' };
const Q = 'utm_source=raven&utm_medium=email&utm_campaign=welcome&utm_content=email-1';
const none = { skip: () => false };

test('cleanTracking merges, trims, resets and rejects', () => {
  const t = T.cleanTracking({ utm: { source: '  news  ', campaign: 'x'.repeat(150), content: 'a-{n}' } }, T.NEW_TRACKING);
  assert.equal(t.utm.source, 'news');
  assert.equal(t.utm.campaign!.length, 100);
  assert.equal(t.utm.content, 'a-{n}');
  assert.equal(t.opens, true);
  const r = T.cleanTracking({ opens: false, utm: { campaign: null, content: null } }, t);
  assert.equal(r.opens, false);
  assert.equal(r.utm.campaign, undefined);
  assert.equal('content' in r.utm, false);
  assert.throws(() => T.cleanTracking({ utm: { source: '  ' } }, T.NEW_TRACKING));
  assert.throws(() => T.cleanTracking({ utm: { medium: '' } }, T.NEW_TRACKING));
  assert.equal(T.NEW_TRACKING.utm.source, 'raven');
});

test('utmParams and slugForUtm', () => {
  assert.equal(T.utmParams(T.OLD_TRACKING, { id: 1, name: 'x' }, 1, null), null);
  assert.deepEqual(T.utmParams(T.NEW_TRACKING, { id: 3, name: 'Welcome Series!' }, 2, null), { utm_source: 'raven', utm_medium: 'email', utm_campaign: 'welcome-series', utm_content: 'email-2' });
  assert.equal(T.utmParams(T.NEW_TRACKING, { id: 3, name: '!!!' }, 1, null)!.utm_campaign, 'campaign-3');
  assert.equal(T.utmParams(T.NEW_TRACKING, { id: 3, name: 'a' }, 1, 2)!.utm_content, 'email-1-v2');
  const t = T.cleanTracking({ utm: { campaign: 'Fixed', content: 'step{n}-{n}' } }, T.NEW_TRACKING);
  const p = T.utmParams(t, { id: 3, name: 'a' }, 4, 1)!;
  assert.equal(p.utm_campaign, 'Fixed');
  assert.equal(p.utm_content, 'step4-4-v1');
  assert.equal(T.slugForUtm('  קמפיין ברוכים הבאים 2026! '), 'קמפיין-ברוכים-הבאים-2026');
  assert.equal(T.slugForUtm('x'.repeat(80)).length, 60);
  assert.equal(T.slugForUtm('---'), '');
});

test('tagUrl', () => {
  assert.equal(T.tagUrl('https://a.example/', P), `https://a.example/?${Q}`);
  assert.equal(T.tagUrl('https://a.example/p?x=1#top', P), `https://a.example/p?x=1&${Q}#top`);
  assert.equal(T.tagUrl('https://a.example/p?#top', P), `https://a.example/p?${Q}#top`);
  assert.equal(T.tagUrl('https://a.example/p?x=1&', P), `https://a.example/p?x=1&${Q}`);
  assert.equal(T.tagUrl('https://a.example/#a?b', P), `https://a.example/?${Q}#a?b`);
  assert.equal(T.tagUrl('https://a.example/?UTM_Source=z', P), 'https://a.example/?UTM_Source=z');
  assert.equal(T.tagUrl('https://a.example/f?X-Amz-Signature=abc&X-Amz-Date=1', P), 'https://a.example/f?X-Amz-Signature=abc&X-Amz-Date=1');
  assert.equal(T.tagUrl('https://a.example/f?sig=abc', P), 'https://a.example/f?sig=abc');
  assert.equal(T.tagUrl('mailto:a@example.com', P), 'mailto:a@example.com');
  assert.equal(T.tagUrl('javascript:alert(1)', P), 'javascript:alert(1)');
  assert.equal(T.tagUrl('https://a.example/a%20b?q=%C3%A9', P), `https://a.example/a%20b?q=%C3%A9&${Q}`);
  assert.match(T.tagUrl('https://a.example/', { utm_campaign: 'קמפיין & x' }), /utm_campaign=%D7[^&]*%20%26%20x$/);
});

test('tagLinks html: quotes, entities, case, comments, skip', () => {
  const html = [
    '<A HREF="https://a.example/1">one</A>',
    "<a class=x href='https://a.example/2?x=1&amp;y=2#f'>two</a>",
    '<a href=https://a.example/3>three</a>',
    '<area href="https://a.example/4">',
    '<!-- <a href="https://a.example/hidden">x</a> -->',
    '<style>a{background:url(https://a.example/css)}</style>',
    '<img src="https://a.example/img.png">',
    '<a href="mailto:x@example.com">m</a><a href="#top">t</a>',
    '<a href="https://app.example/unsub/9">u</a>',
    '<a href="https://a.example/5?utm_source=mine">own</a>',
    '<p>https://a.example/visible</p>',
    '<a data-href="https://a.example/no" href="https://a.example/6">six</a>',
  ].join('\n');
  const r = T.tagLinks({ html, text: '' }, P, { skip: (u) => u.includes('/unsub/') }).html;
  assert.ok(r.includes(`<A HREF="https://a.example/1?${Q.replace(/&/g, "&amp;")}">`));
  assert.ok(r.includes(`href='https://a.example/2?x=1&amp;y=2&amp;${Q.replace(/&/g, '&amp;')}#f'`));
  assert.ok(r.includes(`href="https://a.example/3?${Q.replace(/&/g, '&amp;')}"`));
  assert.ok(r.includes(`<area href="https://a.example/4?${Q.replace(/&/g, '&amp;')}">`));
  assert.ok(r.includes('<a href="https://a.example/hidden">'));
  assert.ok(r.includes('url(https://a.example/css)'));
  assert.ok(r.includes('<img src="https://a.example/img.png">'));
  assert.ok(r.includes('href="mailto:x@example.com"') && r.includes('href="#top"'));
  assert.ok(r.includes('href="https://app.example/unsub/9"'));
  assert.ok(r.includes('href="https://a.example/5?utm_source=mine"'));
  assert.ok(r.includes('<p>https://a.example/visible</p>'));
  assert.ok(r.includes('data-href="https://a.example/no" href="https://a.example/6?'));
  // no-op leaves bytes identical
  assert.equal(T.tagLinks({ html: '<a href="#x">y</a> <b', text: 't' }, P, none).html, '<a href="#x">y</a> <b');
});

test('tagLinks text and odd html', () => {
  const text = 'See https://a.example/x, or (https://a.example/y). Also https://a.example/z?a=1.\nhttps://app.example/unsub/1';
  const r = T.tagLinks({ html: '', text }, P, { skip: (u) => u.includes('/unsub/') }).text;
  assert.ok(r.includes(`https://a.example/x?${Q}, or`));
  assert.ok(r.includes(`(https://a.example/y?${Q}).`));
  assert.ok(r.includes(`https://a.example/z?a=1&${Q}.`));
  assert.ok(r.endsWith('https://app.example/unsub/1'));
  const odd = '<a href="https://a.example/unterminated>x</a>';
  assert.equal(T.tagLinks({ html: odd, text: '' }, P, none).html, odd);
  const big = '<a '.repeat(50000) + '<!--' + 'x'.repeat(100000);
  const t0 = Date.now();
  T.tagLinks({ html: big, text: 'http://'.repeat(50000) }, P, none);
  assert.ok(Date.now() - t0 < 2000);
});

test('tokens: open', () => {
  const u = T.openUrl(1234);
  assert.match(u, /^https:\/\/raven\.example\.test\/o\/[0-9a-z]+\.[\w-]+\.gif$/);
  const tok = u.split('/o/')[1];
  assert.equal(T.readOpenToken(tok), 1234);
  assert.equal(T.readOpenToken(tok.replace(/\.gif$/, '')), 1234);
  assert.equal(T.readOpenToken(tok.replace(/^[^.]+/, (2000).toString(36))), null);
  for (const bad of ['', 'x', '.', 'a.b', '1.', '..', tok + 'x']) assert.equal(T.readOpenToken(bad), null);
  assert.equal(T.readOpenToken(undefined as any), null);
});

test('tokens: click is bound to the url', () => {
  const url = 'https://a.example/p?x=1&y=ü#f';
  const link = new URL(T.clickUrl(7, url));
  const token = link.pathname.replace('/c/', '');
  const u = link.searchParams.get('u')!;
  assert.deepEqual(T.readClick(token, u), { messageId: 7, url });
  const evil = Buffer.from('https://evil.example/').toString('base64url');
  assert.equal(T.readClick(token, evil), null);
  assert.equal(T.readClick(token.replace(/^[^.]+/, '8'), u), null);
  assert.equal(T.readClick(T.openUrl(7).split('/o/')[1].replace('.gif', ''), u), null); // an open token is not a click token
  assert.equal(T.readClick('', ''), null);
  assert.equal(T.readClick(token, undefined as any), null);
  // signed javascript: urls are still refused
  const js = 'javascript:alert(1)';
  const jt = new URL(T.clickUrl(7, js));
  assert.equal(T.readClick(jt.pathname.replace('/c/', ''), jt.searchParams.get('u')!), null);
});

test('trackHtml', () => {
  const html = '<html><body><a href="https://a.example/x?a=1&amp;b=2">x</a><a href="https://app.example/unsub/1">u</a><a href="mailto:a@example.com">m</a><a href="#t">t</a></BODY ></html>';
  const r = T.trackHtml(html, { messageId: 5, opens: true, clicks: true, skip: (u) => u.includes('/unsub/') });
  const m = /href="(https:\/\/raven\.example\.test\/c\/[^"]+)"/.exec(r)!;
  const link = new URL(m[1]);
  assert.deepEqual(T.readClick(link.pathname.slice(3), link.searchParams.get('u')!), { messageId: 5, url: 'https://a.example/x?a=1&b=2' });
  assert.ok(r.includes('href="https://app.example/unsub/1"') && r.includes('href="mailto:a@example.com"') && r.includes('href="#t"'));
  assert.match(r, /alt=""[^>]*><\/BODY >/);
  assert.equal(r.split('/o/').length, 2);
  const noBody = T.trackHtml('<p>hi</p>', { messageId: 5, opens: true, clicks: false, skip: () => false });
  assert.ok(noBody.startsWith('<p>hi</p><img ') && noBody.includes('/o/'));
  assert.equal(T.trackHtml('<a href="https://a.example/">x</a>', { messageId: 5, opens: false, clicks: false, skip: () => false }), '<a href="https://a.example/">x</a>');
});
