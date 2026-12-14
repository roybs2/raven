import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Actor } from './core.ts';
import { ops, runOp } from './ops.ts';

const INSTRUCTIONS = `Raven sends lifecycle emails and newsletters for one or more companies (called projects in the API) through Resend or the company's own SMTP mailbox.
New company: save_project -> connect_email (or the server's own key) -> add_domain -> the user adds the DNS records -> verify_domain. email_status says what is missing.
How it fits together: apps call track_event(project, email, event, vars). Triggers turn events into actions (enroll in a sequence, add a tag).
A sequence is a list of emails with delays. A broadcast is one email to everyone matching tags.
Typical setup of a welcome flow: create_email (x N) -> create_campaign(kind "sequence", steps) -> create_trigger(event "signup", action "enroll") -> send_test -> activate_campaign.
Sequence rules (all optional, all evaluated when each email is due, against the contact's tags and vars): a step can have skip_if / only_if (tags_any, tags_all, exclude_tags, vars_equals, vars_set), variants [{when, email_id}] (first match wins; email_id is the default; no default + no match = skip) and add_tags (remember which branch was sent, so later steps can test it). A campaign can have window {from,to,timezone,days} (timezone "contact" uses the contact's vars.timezone), min_gap_minutes, exit_if and max_age_days; a step can override the window and set expire_minutes (skip instead of sending late). A skipped step moves on to the next one, and that step's delay counts from when the skipped step was due. Keep contact state current as tags (save_contact / track_event tags), e.g. "has_order", "connected". Use preview_campaign to see what a sample contact would get. Raven also enforces a daily send cap (RAVEN_DAILY_CAP, project daily_cap): excess mail waits, oldest first.
Rules: nothing sends until a campaign is activated, and only keys with sending rights (or a person in the dashboard) can activate. Never put people who did not sign up into normal campaigns or broadcasts.
People are subscribers (they gave the company their email; the only kind normal campaigns and broadcasts ever reach) or prospects (imported with import_prospects, who did not sign up). Cold email is only possible through a campaign with channel "cold": a sequence for prospects, sent one thread at a time from a mailbox set up for cold email, in working hours, with a small daily limit that grows, stopped for anyone who replies, opts out or bounces. Cold campaigns never use Resend. Mailboxes (SMTP, optional IMAP) are connected by a person in the dashboard, not through this API: list_mailboxes shows them, email_status says what is missing. Prospects who later sign up (track_event) become subscribers. Replies are in list_replies. Do not switch Raven to live mode or activate a cold campaign on your own.
Links in emails get UTM tags (utm_source, utm_medium, utm_campaign, utm_content) unless the campaign's tracking turns them off. Over SMTP Raven also counts opens and clicks; on Resend those are set in Resend.
Templates use {{var}} and {{var | fallback}}. A var without a fallback that a contact lacks holds that email; fix the contact's vars with save_contact and it goes out.
When an email depends on a fact about the person (their plan, a link, a channel), use a var with no fallback, so a missing value holds the email rather than sending a wrong one.
Every email gets an unsubscribe link and the company's footer. Do not delete a company, or send to real people, unless the user asked for it.`;

/** One stateless MCP server per request, bound to the caller's key. */
export async function handleMcp(req: Request, actor: Actor): Promise<Response> {
  const server = new McpServer({ name: 'raven', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  for (const op of ops) {
    if (op.personOnly) continue; // mailbox passwords are never handled by an agent
    server.registerTool(
      op.name,
      { description: op.description, inputSchema: op.input.shape, annotations: { readOnlyHint: !!op.readOnly } },
      async (args: unknown) => {
        try {
          const result = await runOp(actor, op.name, args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (e: any) {
          return { isError: true, content: [{ type: 'text' as const, text: e?.message || String(e) }] };
        }
      },
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
