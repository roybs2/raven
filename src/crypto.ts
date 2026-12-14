import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 24) => randomBytes(bytes).toString('base64url');

export const sign = (s: string) => createHmac('sha256', config.secret).update(s).digest('base64url').slice(0, 32);

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const unsubscribeToken = (contactId: number) => `${contactId.toString(36)}.${sign(`unsub:${contactId}`)}`;

export function readUnsubscribeToken(token: string): number | null {
  const [id36, sig] = token.split('.');
  if (!id36 || !sig) return null;
  const id = parseInt(id36, 36);
  return Number.isFinite(id) && safeEqual(sig, sign(`unsub:${id}`)) ? id : null;
}

export const unsubscribeUrl = (contactId: number) => `${config.baseUrl}/u/${unsubscribeToken(contactId)}`;

export function sessionCookie(days = 30): string {
  const exp = Date.now() + days * 86_400_000;
  return `${exp}.${sign(`session:${exp}`)}`;
}

export function readSessionCookie(v: string | undefined): boolean {
  if (!v) return false;
  const [exp, sig] = v.split('.');
  return !!exp && !!sig && Number(exp) > Date.now() && safeEqual(sig, sign(`session:${exp}`));
}

const sealKey = () => createHash('sha256').update(`raven-seal:${config.secret}`).digest();

/** Encrypts a secret for storage (AES-256-GCM, key derived from RAVEN_SECRET). */
export function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', sealKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
}

/** Null if it was sealed with another RAVEN_SECRET or is damaged. */
export function unseal(sealed: string): string | null {
  try {
    const b = Buffer.from(sealed, 'base64url');
    const d = createDecipheriv('aes-256-gcm', sealKey(), b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

/** Verifies a Resend (Svix) webhook signature. */
export function verifySvix(body: string, headers: { id?: string; timestamp?: string; signature?: string }, secret: string): boolean {
  if (!headers.id || !headers.timestamp || !headers.signature || !secret) return false;
  if (!(Math.abs(Date.now() / 1000 - Number(headers.timestamp)) <= 300)) return false; // also rejects a non-number
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${body}`).digest('base64');
  return headers.signature.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    return ver === 'v1' && !!sig && safeEqual(sig, expected);
  });
}
