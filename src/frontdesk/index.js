import { readFileSync } from 'node:fs';
import { localNow } from '../time.js';
import { frontDeskPrompt, detectFocus } from './prompt.js';
import { frontDeskTools, FrontDeskRunner, emptyLead } from './tools.js';
import { buildSummary, hasSubstance } from './summary.js';

export function loadDesk(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function greeting(desk) {
  return `Hi, you've reached ${desk.owner}'s assistant at ${desk.company}. How can I help you today?`;
}

// The front-desk "flavour" a CallSession runs with instead of the booking
// line: its prompt, tools, silence nudges and the summary email at the end.
export function createFrontDesk({ desk, mailer, log = () => {}, now = () => new Date() }) {
  return {
    mode: 'front-desk',
    // Tools that only record details: after them, a reply already spoken this
    // turn is enough.
    quietTools: ['save_lead', 'request_written_followup', 'request_call'],
    desk,
    today: () => localNow(desk.timezone, now()),
    // focus comes from what the caller has said so far (see prompt.js).
    prompt: ({ today, callerPhone, channel, transcript = [], lead = null }) => {
      const said = transcript.filter((t) => t.who === 'caller').map((t) => t.text).join(' ');
      return frontDeskPrompt({ desk, today, callerPhone, channel, focus: detectFocus(desk, said, lead?.service_id) });
    },
    tools: () => frontDeskTools(desk),
    runner: (session, lead) => new FrontDeskRunner({ desk, session, lead: lead ?? emptyLead(), log }),
    nudge: 'Are you still there? Take your time. I can tell you about e-invoicing, clinic lead follow-up, or fixing an app.',
    goodbye: `I'll let you go for now. You can also write to ${desk.contactEmail}. Goodbye.`,
    // Emails the summary once per conversation. Returns the mail result, or
    // null when there was nothing worth sending.
    async sendSummary({ lead, transcript, callerPhone, channel, startedAt }) {
      if (lead.summarySent || !hasSubstance(lead, transcript)) return null;
      lead.summarySent = true;
      const mail = buildSummary({ desk, lead, transcript, callerPhone, channel, startedAt });
      try {
        const res = await mailer.send({ ...mail, replyTo: lead.email || undefined });
        return { sent: true, id: res.id ?? null, subject: mail.subject };
      } catch (err) {
        lead.summarySent = false;
        log('summary not sent', err.message);
        return { sent: false, subject: mail.subject };
      }
    },
  };
}
