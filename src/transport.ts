import { config } from './config.ts';
import { sendSmtp, type MailboxConfig } from './mailbox.ts';

export interface OutgoingEmail {
  messageId: number;
  apiKey: string; // the company's Resend key, or the server's (empty for a mailbox message)
  mailbox?: MailboxConfig; // set = this message goes out by SMTP through this mailbox, and never by Resend
  rfcMessageId?: string;
  inReplyTo?: string | null;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  attachments: { filename: string; content: string }[]; // base64 content
}

export type SendResult =
  | { ok: true; providerId: string }
  | { ok: false; retry: boolean; error: string; mailboxDown?: boolean; bounced?: boolean };

export type Transport = (email: OutgoingEmail) => Promise<SendResult>;

const logTransport: Transport = async (email) => ({ ok: true, providerId: `log-${email.messageId}` });

const resendTransport: Transport = async (email) => {
  if (!email.apiKey) return { ok: false, retry: false, error: 'no Resend API key: connect one for this company or set RESEND_API_KEY' };
  let res: Response;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${email.apiKey}`,
        'Content-Type': 'application/json',
        // Resend drops a repeat of the same key, so a retry after a timeout cannot double-send.
        'Idempotency-Key': `raven-message-${email.messageId}`,
      },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        reply_to: email.replyTo || undefined,
        subject: email.subject,
        html: email.html,
        text: email.text,
        headers: email.headers,
        attachments: email.attachments.length ? email.attachments : undefined,
        tags: [{ name: 'raven_message', value: String(email.messageId) }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e: any) {
    return { ok: false, retry: true, error: `network: ${e?.message || e}` };
  }
  const body: any = await res.json().catch(() => ({}));
  if (res.ok && body.id) return { ok: true, providerId: body.id };
  const retry = res.status === 429 || res.status >= 500;
  return { ok: false, retry, error: `resend ${res.status}: ${body.message || body.name || res.statusText}` };
};

const smtpTransport: Transport = async (email) => {
  const mb = email.mailbox!;
  return sendSmtp(mb, {
    from: email.from, to: email.to, replyTo: email.replyTo, subject: email.subject, html: email.html, text: email.text,
    headers: email.headers, attachments: email.attachments, rfcMessageId: email.rfcMessageId ?? '', inReplyTo: email.inReplyTo ?? null,
  });
};

// A message with a mailbox goes by SMTP and nothing else; one without goes by Resend. There is no fallback either way.
const liveTransport: Transport = (email) => (email.mailbox ? smtpTransport(email) : resendTransport(email));

let override: Transport | undefined;
/** Tests swap the transport here. */
export const setTransport = (t: Transport | undefined) => { override = t; };
export const transport = (): Transport => override ?? (config.live ? liveTransport : logTransport);
