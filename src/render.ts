import { marked } from 'marked';

export type Format = 'text' | 'markdown' | 'html';

export interface RenderInput {
  subject: string;
  body: string;
  format: Format;
  vars: Record<string, unknown>;
  project: { name: string; footer: string };
  unsubscribeUrl: string;
  files?: { filename: string; url: string }[];
  /** Cold email: plain paragraphs, then the footer and unsubscribe link as small lines. No layout or styling. */
  simple?: boolean;
}

export interface Rendered {
  subject: string;
  html: string;
  text: string;
  missing: string[];
}

const TAG = /\{\{\s*([\w.]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function lookup(vars: Record<string, unknown>, path: string): unknown {
  let cur: any = vars;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Lists the variable names a template uses, e.g. "first_name" or "vars.channel". */
export function variablesIn(...templates: string[]): string[] {
  const out = new Set<string>();
  for (const t of templates) for (const m of t.matchAll(TAG)) out.add(m[1]);
  return [...out];
}

/**
 * Replaces {{name}} and {{name | fallback}}. A variable with no fallback that is
 * missing or empty is reported in `missing`: the caller holds the email instead of
 * sending it with a hole in it.
 */
export function fill(template: string, vars: Record<string, unknown>, escape: boolean, missing: Set<string>): string {
  return template.replace(TAG, (_m, name: string, fallback: string | undefined) => {
    const v = lookup(vars, name);
    let s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (s === '') {
      if (fallback === undefined) missing.add(name);
      s = fallback ?? '';
    }
    return escape ? escapeHtml(s) : s;
  });
}

const URL_RE = /\bhttps?:\/\/[^\s<>"')]+/g;

function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(URL_RE, (u) => `<a href="${u}">${u}</a>`).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const l = label.replace(/<[^>]+>/g, '').trim();
      return l && l !== href ? `${l} (${href})` : href;
    })
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|ul|ol|table|tr|blockquote)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_m, e) => ENTITIES[e])
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function layout(inner: string, footerHtml: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="max-width:600px;margin:0 auto;padding:24px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;color:#1f2328">
${inner}
<div style="margin-top:32px;padding-top:16px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#6b7280">${footerHtml}</div>
</div></body></html>`;
}

export function render(input: RenderInput): Rendered {
  const missing = new Set<string>();
  const vars = { ...input.vars, unsubscribe_url: input.unsubscribeUrl, project_name: input.project.name };
  const subject = fill(input.subject, vars, false, missing).replace(/\s+/g, ' ').trim();

  let inner: string;
  let text: string;
  if (input.format === 'text') {
    text = fill(input.body, vars, false, missing);
    inner = textToHtml(text);
  } else if (input.format === 'markdown') {
    const md = fill(input.body, vars, true, missing);
    inner = marked.parse(md, { async: false, gfm: true, breaks: true }) as string;
    text = htmlToText(inner);
  } else {
    inner = fill(input.body, vars, true, missing);
    text = htmlToText(inner);
  }

  if (input.files?.length) {
    inner += `\n<p>${input.files.map((f) => `<a href="${escapeHtml(f.url)}">${escapeHtml(f.filename)}</a>`).join('<br>')}</p>`;
    text += '\n\n' + input.files.map((f) => `${f.filename}: ${f.url}`).join('\n');
  }

  const footer = input.project.footer.trim();
  const footerHtml = [footer && escapeHtml(footer).replace(/\n/g, '<br>'), `<a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a>`]
    .filter(Boolean)
    .join('<br>');
  if (input.simple) {
    const small = `<p style="font-size:12px;color:#6b7280">${footerHtml}</p>`;
    const body = input.format === 'html' && /<\/body>/i.test(inner) ? inner.replace(/<\/body>/i, `${small}</body>`) : `${inner}\n${small}`;
    text = `${text.trim()}\n\n--\n${footer ? footer + '\n' : ''}Unsubscribe: ${input.unsubscribeUrl}\n`;
    return { subject, html: body, text, missing: [...missing] };
  }
  const html = input.format === 'html' && /<html[\s>]/i.test(inner) ? inner.replace(/<\/body>/i, `<div style="font-size:12px;color:#6b7280;margin-top:24px">${footerHtml}</div></body>`) : layout(inner, footerHtml);
  text = `${text.trim()}\n\n--\n${footer ? footer + '\n' : ''}Unsubscribe: ${input.unsubscribeUrl}\n`;

  return { subject, html, text, missing: [...missing] };
}
