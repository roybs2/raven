import { z } from 'zod';
import * as core from './core.ts';
import * as connect from './connect.ts';
import * as mailboxes from './mailboxes.ts';
import type { Actor } from './core.ts';

/**
 * Every Raven operation, defined once. The REST API (POST /api/<name>), the MCP server
 * and the dashboard all call these, so agents and people see exactly the same system.
 */
export interface Op {
  name: string;
  description: string;
  input: z.ZodObject<any>;
  readOnly?: boolean;
  /** Only a person (the dashboard or the local CLI) may run it: API keys and agents are refused. For anything that handles mailbox passwords. */
  personOnly?: true;
  run: (actor: Actor, input: any) => unknown;
}

const project = z.string().describe('Company (project) slug, e.g. "acme". See list_projects');
const format = z.enum(['text', 'markdown', 'html']).describe('text: plain text, links become clickable. markdown: rendered to HTML. html: full HTML');
const vars = z.record(z.string(), z.any());
const audience = z.object({
  tags_any: z.array(z.string()).optional().describe('Contact has at least one of these tags'),
  tags_all: z.array(z.string()).optional().describe('Contact has all of these tags'),
  exclude_tags: z.array(z.string()).optional().describe('Contact has none of these tags'),
}).describe('Who gets it. Empty = every subscribed contact in the project');
const cond = z.object({
  tags_any: z.array(z.string()).optional().describe('Contact has at least one of these tags'),
  tags_all: z.array(z.string()).optional().describe('Contact has all of these tags'),
  exclude_tags: z.array(z.string()).optional().describe('Contact has none of these tags'),
  vars_equals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Contact vars that must equal these values (case-insensitive), e.g. {"channel": "WhatsApp"}'),
  vars_set: z.array(z.string()).optional().describe('Contact vars that must be present and non-empty'),
}).describe('A test on the contact, checked at the moment the email would go out. All parts given must hold. An empty condition matches everyone.');
const days = z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']));
const window = z.object({
  from: z.string().describe('Opens at this local time, HH:MM 24 hour, e.g. "09:00"'),
  to: z.string().describe('Closes at this local time, e.g. "17:00". If earlier than from, the window runs overnight ("21:00" to "07:30")'),
  timezone: z.string().optional().describe('IANA name like "America/New_York" (default "UTC"), or "contact" to use the contact\'s own vars.timezone (UTC if they have none)'),
  days: days.optional().describe('Only on these weekdays (default every day)'),
}).describe('Allowed send hours. An email that falls due outside it waits until the window opens.');
const steps = z.array(z.object({
  email_id: z.number().int().optional().describe('The email this step sends. Optional only if variants are given: then, when no variant matches, the step is skipped'),
  delay_minutes: z.number().int().min(0).optional().describe('Wait after enrollment (first step) or after the previous step was sent. 1440 = 1 day. If the previous step was skipped, counts from when that step was due'),
  skip_if: cond.optional().describe('Skip this step (move on to the next) if the contact matches, e.g. they already used the feature this email explains'),
  only_if: cond.optional().describe('Send this step only if the contact matches; otherwise skip it'),
  variants: z.array(z.object({
    when: cond.optional().describe('Omit on the last variant to make it a catch-all'),
    email_id: z.number().int(),
    add_tags: z.array(z.string()).optional().describe('Tags to add when this variant is sent'),
  })).optional().describe('Pick the email by contact state: the first variant whose "when" matches is sent; otherwise email_id (the default) is sent. Evaluated when the email goes out'),
  add_tags: z.array(z.string()).optional().describe('Tags added to the contact when this step is sent. Later steps can test them, e.g. only_if/skip_if on "got_welcome_no_teammate"'),
  window: z.union([window, z.literal('any')]).optional().describe('Overrides the campaign window for this step. "any" = send at any hour'),
  expire_minutes: z.number().int().min(1).optional().describe('If the step cannot go out within this long after it fell due (window, gap, cap), skip it instead of sending late'),
}));
const sequenceSettings = {
  window: window.nullable().optional().describe('Sequence only. Default send hours for every step (a step can override). null removes it'),
  min_gap_minutes: z.number().int().min(0).nullable().optional().describe('Sequence only. At least this long between two emails of this campaign to the same contact; a step that falls due sooner waits. 0/null = no gap'),
  exit_if: cond.nullable().optional().describe('Sequence only. Stop sending to a contact the moment they match, e.g. {"tags_any": ["customer","internal"]}. Checked before every step and again just before sending'),
  max_age_days: z.number().int().min(0).nullable().optional().describe('Sequence only. Stop sending to a contact enrolled more than this many days ago'),
};
const fileRefs = z.array(z.object({
  file_id: z.number().int(),
  as: z.enum(['attachment', 'link']).describe('attachment: attached to the email. link: a download link added under the body'),
}));
const sender = z.object({
  key: z.string().describe('Short name, e.g. "cold" or "support"'),
  from_email: z.string(), from_name: z.string().optional(), reply_to: z.string().optional(),
});
const senderKey = z.string().describe('Which project sender to send from (see list_projects all_senders). Omit or "default" for the project\'s own from address');
const tracking = z.object({
  opens: z.boolean().optional().describe('Add a tiny image to count opens. Only for email sent by SMTP; on Resend, opens are set in Resend'),
  clicks: z.boolean().optional().describe('Send link clicks through this server to count them. Only for SMTP; on Resend, set in Resend'),
  utm: z.object({
    on: z.boolean().optional().describe('Add utm_source, utm_medium, utm_campaign and utm_content to links in the email (Resend and SMTP). Links already carrying utm_ parameters and Raven\'s own links are left alone'),
    source: z.string().optional().describe('Default "raven"'),
    medium: z.string().optional().describe('Default "email"'),
    campaign: z.string().nullable().optional().describe('Default (null): the campaign name as a slug, fixed when the campaign first starts'),
    content: z.string().nullable().optional().describe('Default (null): "email-<step>", plus "-v<n>" for a variant. "{n}" in your own value becomes the step number'),
  }).optional(),
}).describe('Link and open tracking and UTM tags for this campaign');
const id = (what: string) => z.number().int().describe(`${what} id`);

const mailboxFields = {
  project,
  mailbox_id: z.number().int().optional().describe('Edit this saved mailbox. Without it a new one is made'),
  provider: z.enum(['google', 'other']).optional().describe('"google" fills in Gmail\'s servers; use an app password'),
  email: z.string().optional(), from_name: z.string().optional(), reply_to: z.string().optional(),
  username: z.string().optional().describe('Default: the email address'),
  password: z.string().optional().describe('Required for a new mailbox, and again if the host or username changes. Otherwise the saved one is kept'),
  smtp_host: z.string().optional(), smtp_port: z.number().int().optional().describe('465 = implicit TLS; other ports need STARTTLS'),
  imap_host: z.string().nullable().optional().describe('Lets Raven see replies and bounces'), imap_port: z.number().int().nullable().optional(),
  cold: z.boolean().optional().describe('Use this mailbox for cold sequences. Needs IMAP'),
};

const ops: Op[] = [
  { name: 'list_projects', readOnly: true, description: 'List the companies (called projects in the API) this key can use, with sender settings.', input: z.object({}), run: (a) => core.listProjects(a) },
  {
    name: 'save_project', description: 'Create or update a company (project): its default sender (from_email, from_name, reply_to), extra senders (e.g. a second domain; a campaign picks one by key), footer (postal address line) and the addresses test sends may go to. senders replaces the whole list of extra senders.',
    input: z.object({ slug: z.string(), name: z.string().optional(), from_email: z.string().optional(), from_name: z.string().optional(), reply_to: z.string().optional(), footer: z.string().optional(), test_recipients: z.array(z.string()).optional(), senders: z.array(sender).optional(), daily_cap: z.number().int().min(0).nullable().optional().describe('Max emails this project sends in any rolling 24 hours (null = only the global RAVEN_DAILY_CAP applies). Excess waits, oldest first') }),
    run: core.saveProject,
  },
  { name: 'delete_project', description: 'Delete a company (project) and everything in it: contacts, emails, campaigns, files, history and its API keys. Cannot be undone. Ask the user before calling this. Needs an all-companies key with send rights.', input: z.object({ project, confirm: z.string().describe('The slug again, to confirm') }), run: connect.deleteProject },
  { name: 'email_status', readOnly: true, description: 'Is this company ready to send? Shows the default connection (resend or smtp), the mailboxes, which Resend key is used, each Resend sender domain with its verification status and the DNS records to add, the delivery webhook, and next_steps.', input: z.object({ project }), run: connect.emailStatus },
  {
    name: 'connect_email', description: 'Connect a company to its own Resend account. Checks the key, stores it encrypted (it is never shown again) and, with a full access key on a public https Raven, sets up the delivery webhook. Without this a company uses the server\'s RESEND_API_KEY. Needs an all-companies key with send rights.',
    input: z.object({ project, resend_api_key: z.string().min(1), webhook_secret: z.string().optional().describe('Only if you made the webhook in Resend yourself: its signing secret (whsec_...)') }),
    run: connect.connectEmail,
  },
  { name: 'disconnect_email', description: 'Remove a company\'s own Resend key and webhook. It then uses the server\'s RESEND_API_KEY, if there is one.', input: z.object({ project }), run: connect.disconnectEmail },
  { name: 'add_domain', description: 'Register a sender domain of this company in Resend and return the DNS records to add at the DNS provider.', input: z.object({ project, domain: z.string().optional().describe('Default: the domain of from_email') }), run: connect.addDomain },
  { name: 'verify_domain', description: 'Ask Resend to check a domain\'s DNS records now. DNS can take a while; call email_status later to see the result.', input: z.object({ project, domain: z.string().optional() }), run: connect.verifyDomain },
  {
    name: 'track_event', description: 'Record that something happened to a person (e.g. "signup", "trial_ended"). Creates or updates the contact, merges vars and tags, and runs every trigger for that event. This is the one call apps make. If the person was a cold prospect they become a subscriber and their cold sequences stop.',
    input: z.object({ project, email: z.string(), event: z.string(), name: z.string().optional(), vars: vars.optional().describe('Merged into the contact\'s vars; usable in emails as {{key}}'), tags: z.array(z.string()).optional(), data: vars.optional().describe('Stored with the event only') }),
    run: core.trackEvent,
  },
  {
    name: 'save_contact', description: 'Create or update a contact. vars are merged (set a key to null to remove it); tags are added; remove_tags are removed. Updating vars retries any email held for missing vars.',
    input: z.object({ project, email: z.string(), name: z.string().optional(), vars: vars.optional(), tags: z.array(z.string()).optional(), remove_tags: z.array(z.string()).optional(), kind: z.enum(['subscriber', 'prospect']).optional().describe('"subscriber" turns a prospect into a subscriber. New contacts are always subscribers; add prospects with import_prospects') }),
    run: core.saveContact,
  },
  { name: 'get_contact', readOnly: true, description: 'A contact with their campaigns, recent events and recent messages.', input: z.object({ project, email: z.string() }), run: core.getContact },
  {
    name: 'list_contacts', readOnly: true, description: 'Search contacts by tag, status, kind (subscriber or prospect) or text.',
    input: z.object({ project, tag: z.string().optional(), status: z.enum(['subscribed', 'unsubscribed', 'bounced', 'complained']).optional(), kind: z.enum(['subscriber', 'prospect']).optional().describe('subscriber: gave the company their email. prospect: imported for cold email'), search: z.string().optional(), limit: z.number().int().max(500).optional(), offset: z.number().int().optional() }),
    run: core.listContacts,
  },
  { name: 'set_contact_status', description: 'Subscribe or unsubscribe a contact. Unsubscribing stops every campaign for them.', input: z.object({ project, email: z.string(), status: z.enum(['subscribed', 'unsubscribed']) }), run: core.setContactStatus },
  { name: 'delete_contact', description: 'Delete a contact and their history.', input: z.object({ project, email: z.string() }), run: core.deleteContact },

  {
    name: 'create_email', description: 'Create an email. Use {{name}}, {{first_name}}, {{email}} or any contact var like {{channel}}; {{var | fallback}} sets a default. A var with no fallback that the contact lacks HOLDS the email instead of sending it. {{unsubscribe_url}} is available; a footer with an unsubscribe link is always added.',
    input: z.object({ project, name: z.string().describe('Internal name'), subject: z.string(), format: format.optional(), body: z.string(), attachments: fileRefs.optional() }),
    run: core.createEmail,
  },
  { name: 'update_email', description: 'Change an email. Changes apply to future sends, including in running campaigns.', input: z.object({ email_id: id('Email'), name: z.string().optional(), subject: z.string().optional(), format: format.optional(), body: z.string().optional(), attachments: fileRefs.optional() }), run: core.updateEmail },
  { name: 'get_email', readOnly: true, description: 'An email with its body, the vars it uses and the campaigns that use it.', input: z.object({ email_id: id('Email') }), run: core.getEmail },
  { name: 'list_emails', readOnly: true, description: 'List a project\'s emails.', input: z.object({ project }), run: core.listEmails },
  { name: 'delete_email', description: 'Delete an email that no campaign uses.', input: z.object({ email_id: id('Email') }), run: core.deleteEmail },
  {
    name: 'preview_email', readOnly: true, description: 'Render an email for a contact (or sample vars) and report missing vars. Pass email_id, or project + subject + body to preview a draft.',
    input: z.object({ email_id: z.number().int().optional(), project: z.string().optional(), subject: z.string().optional(), format: format.optional(), body: z.string().optional(), contact_email: z.string().optional(), vars: vars.optional() }),
    run: core.previewEmail,
  },
  {
    name: 'send_test', description: 'Send one test copy now (subject gets a [TEST] prefix). Keys that cannot send may only send to the project\'s test recipients.',
    input: z.object({ email_id: id('Email'), to: z.string(), contact_email: z.string().optional().describe('Render with this contact\'s vars'), vars: vars.optional(), sender: senderKey.optional(), campaign_id: z.number().int().optional().describe('Send from this campaign\'s sender') }),
    run: core.sendTest,
  },
  { name: 'upload_file', description: 'Upload a file (max 10 MB) to attach to emails or link to. Returns a public URL.', input: z.object({ project, filename: z.string(), content_type: z.string().optional(), content_base64: z.string() }), run: core.uploadFile },
  { name: 'list_files', readOnly: true, description: 'List uploaded files with their public URLs.', input: z.object({ project }), run: core.listFiles },
  { name: 'delete_file', description: 'Delete an uploaded file.', input: z.object({ file_id: id('File') }), run: core.deleteFile },

  {
    name: 'create_campaign', description: 'Create a campaign as a draft. kind "sequence": steps sent one after another with delays, to contacts added by triggers or enroll. Steps can be conditional (skip_if / only_if on tags and vars), pick an email by variants, add tags when sent and expire; the campaign can have a send window (hours + timezone), a minimum gap between emails, exit_if and max_age_days. Conditions are checked when each email is due, so keep contact tags current (save_contact / track_event tags). kind "broadcast": one email (email_id) to an audience at a time. Nothing sends until activate_campaign. channel "cold" makes a cold sequence: only for prospects (import_prospects, then enroll), sent from a cold mailbox with a send window of working hours, paced and capped per mailbox, as one thread, and stopped when someone replies. Links get UTM tags and, over SMTP, open and click tracking (see tracking).',
    input: z.object({ project, name: z.string(), kind: z.enum(['sequence', 'broadcast']), channel: z.enum(['normal', 'cold']).optional().describe('normal (default): to subscribers only. cold: a sequence to imported prospects only, sent by a mailbox set up for cold email (never Resend). Cannot be changed later'), tracking: tracking.optional(), steps: steps.optional(), email_id: z.number().int().optional().describe('Broadcast: the email to send'), audience: audience.optional(), scheduled_at: z.string().optional().describe('Broadcast: ISO time to send'), sender: senderKey.optional(), ...sequenceSettings }),
    run: core.createCampaign,
  },
  {
    name: 'update_campaign', description: 'Change a campaign\'s name, steps (replaces the whole list), audience, schedule, sender or sequence settings (window, min_gap_minutes, exit_if, max_age_days). If a key that cannot send changes the steps or sender of a running sequence, the sequence pauses until it is approved again.',
    input: z.object({ campaign_id: id('Campaign'), name: z.string().optional(), steps: steps.optional(), email_id: z.number().int().optional(), audience: audience.optional(), scheduled_at: z.string().nullable().optional(), sender: senderKey.nullable().optional(), tracking: tracking.optional(), ...sequenceSettings }),
    run: core.updateCampaign,
  },
  {
    name: 'preview_campaign', readOnly: true, description: 'Dry run of a sequence for a sample contact (contact_email of an existing contact, and/or tags and vars): per step, whether it would be sent or skipped (and why), which variant and email, the rendered subject, missing vars, the window. Tags that earlier steps add are counted. Nothing is sent.',
    input: z.object({ campaign_id: id('Campaign'), contact_email: z.string().optional(), tags: z.array(z.string()).optional().describe('Extra tags for the sample contact'), vars: vars.optional(), name: z.string().optional() }),
    run: core.previewCampaign,
  },
  { name: 'get_campaign', readOnly: true, description: 'A campaign with steps, triggers, enrollment counts and send stats (sent, delivered, opened, clicked, bounced, held).', input: z.object({ campaign_id: id('Campaign') }), run: core.getCampaign },
  { name: 'list_campaigns', readOnly: true, description: 'List campaigns with stats. Archived ones are hidden unless status is "archived".', input: z.object({ project, status: z.string().optional() }), run: core.listCampaigns },
  { name: 'activate_campaign', description: 'Approve and start: a sequence starts sending; a broadcast is scheduled (send_at, or its scheduled_at, or now). Also resumes a paused campaign. Needs a key that can send (or a person in the dashboard).', input: z.object({ campaign_id: id('Campaign'), send_at: z.string().optional() }), run: core.activateCampaign },
  { name: 'pause_campaign', description: 'Pause a sequence or a sending broadcast; unschedule a scheduled broadcast. Any key may pause.', input: z.object({ campaign_id: id('Campaign') }), run: core.pauseCampaign },
  { name: 'archive_campaign', description: 'Stop a campaign for good, end its enrollments and disable its triggers.', input: z.object({ campaign_id: id('Campaign') }), run: core.archiveCampaign },
  { name: 'enroll', description: 'Add contacts to a sequence, by email (contacts are created if new) and/or by audience tags. Unsubscribed contacts and people already enrolled are skipped. A normal sequence takes subscribers only and a cold sequence takes imported prospects only (it never creates contacts: unknown addresses are counted, not added).', input: z.object({ campaign_id: id('Campaign'), emails: z.array(z.string()).optional(), audience: audience.optional() }), run: core.enroll },
  { name: 'unenroll', description: 'Remove one contact from a sequence.', input: z.object({ campaign_id: id('Campaign'), email: z.string() }), run: core.unenroll },

  {
    name: 'create_trigger', description: 'When an event arrives (from track_event), do something: enroll in a sequence, stop a sequence (unenroll), add a tag or remove a tag. Example: event "signup" -> enroll campaign 3; event "newsletter_optin" -> tag "newsletter".',
    input: z.object({ project, event: z.string(), action: z.enum(['enroll', 'unenroll', 'tag', 'untag']), campaign_id: z.number().int().optional(), tag: z.string().optional() }),
    run: core.createTrigger,
  },
  { name: 'list_triggers', readOnly: true, description: 'List a project\'s triggers.', input: z.object({ project }), run: core.listTriggers },
  { name: 'set_trigger_enabled', description: 'Turn a trigger on or off.', input: z.object({ trigger_id: id('Trigger'), enabled: z.boolean() }), run: core.setTriggerEnabled },
  { name: 'delete_trigger', description: 'Delete a trigger.', input: z.object({ trigger_id: id('Trigger') }), run: core.deleteTrigger },

  {
    name: 'list_messages', readOnly: true, description: 'The send log. status: queued, held (missing vars), sent, delivered, opened, clicked, bounced, complained, failed, cancelled. A message has one status, its latest; to find everyone who opened or clicked use engaged.',
    input: z.object({ project, campaign_id: z.number().int().optional(), status: z.string().optional(), engaged: z.enum(['opened', 'clicked']).optional().describe('opened: every message that was opened, including those clicked since. clicked: every message with a click'), email: z.string().optional(), limit: z.number().int().max(500).optional(), offset: z.number().int().optional() }),
    run: core.listMessages,
  },
  { name: 'get_message', readOnly: true, description: 'One sent (or held) message, with its full rendered HTML and text.', input: z.object({ message_id: id('Message') }), run: core.getMessage },
  { name: 'retry_message', description: 'Queue a failed message again.', input: z.object({ message_id: id('Message') }), run: core.retryMessage },
  { name: 'stats', readOnly: true, description: 'Project overview: contacts by status, sends, opens, clicks, bounces and events over the last N days, plus send_limits (emails used out of the daily caps in the last 24 hours).', input: z.object({ project, days: z.number().int().optional() }), run: core.stats },

  {
    name: 'import_prospects', description: 'Import people who did NOT sign up, for cold sequences (channel "cold"). source (where the list came from) is required. They are never added to normal campaigns or broadcasts. Existing subscribers are never changed, and nobody\'s status changes: unsubscribed, bounced or complained people stay blocked. Existing prospects get name, vars and tags merged. dry_run: true only counts. Up to 5000 rows per call.',
    input: z.object({ project, source: z.string().min(1).describe('Where this list came from, e.g. "directory export 2026-12"'), rows: z.array(z.object({ email: z.string(), name: z.string().optional(), country: z.string().optional(), vars: vars.optional(), tags: z.array(z.string()).optional() })).max(5000), dry_run: z.boolean().optional() }),
    run: mailboxes.importProspects,
  },
  { name: 'list_mailboxes', readOnly: true, description: 'The SMTP mailboxes of a company, with status, whether each is for cold email, its daily cold limit and which one is the default connection. Passwords are never shown. Mailboxes are connected by a person in the dashboard, not through the API.', input: z.object({ project }), run: mailboxes.listMailboxes },
  {
    name: 'test_mailbox', personOnly: true, description: 'Dashboard only. Check a mailbox: SMTP and IMAP login, a test email to itself with its SPF and DKIM, DMARC, and for cold email whether its domain is also used for normal email. Give the settings, or mailbox_id alone to test the saved one.',
    input: z.object(mailboxFields).extend({ accept_responsibility: z.boolean().optional() }),
    run: mailboxes.testMailbox,
  },
  {
    name: 'connect_mailbox', personOnly: true, description: 'Dashboard only. Connect (or edit) an SMTP mailbox for a company. The login is checked first and nothing is saved if it fails. The password is stored encrypted and never shown again. cold needs IMAP and accept_responsibility. The first mailbox of a company with no Resend account becomes its default connection.',
    input: z.object(mailboxFields).extend({ accept_responsibility: z.boolean().optional().describe('Required to turn cold on: you are responsible for who you email'), make_default: z.boolean().optional() }),
    run: mailboxes.connectMailbox,
  },
  { name: 'remove_mailbox', personOnly: true, description: 'Dashboard only. Remove a mailbox. Refused while a campaign still sends from it.', input: z.object({ mailbox_id: id('Mailbox') }), run: mailboxes.removeMailbox },
  { name: 'set_default_connection', personOnly: true, description: 'Dashboard only. Choose what the company\'s "default" sender uses: a mailbox (SMTP) or null for Resend. Emails already queued keep the connection they were made for.', input: z.object({ project, mailbox_id: z.number().int().nullable() }), run: mailboxes.setDefaultConnection },
  {
    name: 'list_replies', readOnly: true, description: 'Replies (and out-of-office notes) read from the mailboxes of a company, newest first, with new_count of unread human replies. status: new, interested, not_interested, blocked.',
    input: z.object({ project, status: z.enum(['new', 'interested', 'not_interested', 'blocked']).optional(), campaign_id: z.number().int().optional(), limit: z.number().int().max(500).optional(), offset: z.number().int().optional() }),
    run: mailboxes.listReplies,
  },
  { name: 'mark_reply', description: 'Mark a reply interested, not_interested or new. "blocked" also unsubscribes the person.', input: z.object({ reply_id: id('Reply'), status: z.enum(['new', 'interested', 'not_interested', 'blocked']) }), run: mailboxes.markReply },

  { name: 'get_settings', readOnly: true, description: 'Server-wide settings. cold_start: how many cold emails a new cold mailbox may send in its first 24 hours (the ramp then adds 2 for every earlier day it sent cold email, up to 30 or cold_start if higher).', input: z.object({}), run: () => core.getSettings() },
  { name: 'save_settings', personOnly: true, description: 'Dashboard only. Change server-wide settings. cold_start: first-day cold email limit per mailbox (default 5).', input: z.object({ cold_start: z.number().int().min(1).max(500).optional().describe('Cold emails a new cold mailbox may send on its first day (default 5). The ramp adds 2 a day from there') }), run: core.saveSettings },
  { name: 'create_api_key', description: 'Create an API key for an app or agent. project limits it to one project. can_send lets it start campaigns.', input: z.object({ name: z.string(), project: z.string().optional(), can_send: z.boolean().optional() }), run: core.createApiKey },
  { name: 'list_api_keys', readOnly: true, description: 'List API keys (not the secrets).', input: z.object({}), run: (a) => core.listApiKeys(a) },
  { name: 'revoke_api_key', description: 'Revoke an API key.', input: z.object({ key_id: id('Key') }), run: core.revokeApiKey },
];

export const opsByName = new Map(ops.map((o) => [o.name, o]));
export { ops };

// The server sets this to wake the worker, so a signup's welcome email goes out in seconds.
let afterWrite: () => void = () => {};
export const onWrite = (fn: () => void) => { afterWrite = fn; };

export async function runOp(actor: Actor, name: string, raw: unknown) {
  const op = opsByName.get(name);
  if (!op) throw new core.RavenError(`unknown operation "${name}"`, 404);
  if (op.personOnly && !actor.person) throw new core.RavenError('only a person in the dashboard can do this', 403);
  const parsed = op.input.safeParse(raw ?? {});
  if (!parsed.success) throw new core.RavenError(`invalid input: ${z.prettifyError(parsed.error)}`);
  const result = await op.run(actor, parsed.data);
  if (!op.readOnly) afterWrite();
  return result;
}

export function describeOps() {
  return ops.map((o) => ({ name: o.name, description: o.description, read_only: !!o.readOnly, person_only: !!o.personOnly, input: z.toJSONSchema(o.input) }));
}
