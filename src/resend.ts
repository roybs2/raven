import { config } from './config.ts';

/** The parts of the Resend API used to connect a company's email: domains and webhooks. Sending is in transport.ts. */

export class ResendError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface DnsRecord { record: string; type: string; name: string; value: string; priority?: number; ttl?: string; status: string }
export interface ResendDomain { id: string; name: string; status: string; open_tracking?: boolean; click_tracking?: boolean; records?: DnsRecord[] }

export const WEBHOOK_EVENTS = ['email.delivered', 'email.opened', 'email.clicked', 'email.bounced', 'email.complained', 'email.failed'];

async function call(key: string, method: string, path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`https://api.resend.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e: any) {
    throw new ResendError(0, 'network', `cannot reach Resend: ${e?.message || e}`);
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new ResendError(res.status, data.name ?? '', data.message || res.statusText);
  return data;
}

/** A "sending access" key is valid for sending but may not read domains or create webhooks. */
export const isSendingOnly = (e: unknown) => e instanceof ResendError && e.code === 'restricted_api_key' && e.status === 401;

export async function listDomains(key: string): Promise<ResendDomain[]> {
  const out: ResendDomain[] = [];
  for (let page = 0, after = ''; page < 20; page++) {
    const r = await call(key, 'GET', `/domains?limit=100${after && `&after=${after}`}`);
    out.push(...(r.data ?? []));
    if (!r.has_more || !r.data?.length) break;
    after = r.data.at(-1).id;
  }
  return out;
}
export const getDomain = (key: string, id: string): Promise<ResendDomain> => call(key, 'GET', `/domains/${id}`);
export const createDomain = (key: string, name: string): Promise<ResendDomain> => call(key, 'POST', '/domains', { name });
export const verifyDomain = (key: string, id: string) => call(key, 'POST', `/domains/${id}/verify`);
export const createWebhook = (key: string, endpoint: string): Promise<{ id: string; signing_secret: string }> =>
  call(key, 'POST', '/webhooks', { endpoint, events: WEBHOOK_EVENTS });
export const deleteWebhook = (key: string, id: string) => call(key, 'DELETE', `/webhooks/${id}`);

/** Resend can only call a public HTTPS address. */
export const canReceiveWebhooks = () => /^https:\/\/(?!localhost|127\.|\[::1\])/.test(config.baseUrl);
