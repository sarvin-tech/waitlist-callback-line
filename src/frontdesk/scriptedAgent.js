import { normaliseEmail } from './tools.js';

// Rule-based stand-in for the language model on the front desk. It speaks the
// same tool protocol as the real model, so the whole flow (tools, lead,
// summary email) runs and is tested offline. Real calls use a chat model.
const YES = /\b(yes|yeah|yep|sure|ok|okay|correct|that's right|sounds good|please|go ahead|let's do it|perfect)\b/;
const NO = /\b(no|nope|not now|not really|nothing else|that's all|that is all)\b/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/;

// Pulls an email out of what the caller said, spoken ("sam dot lee at
// example dot com") or typed.
function findEmail(raw) {
  const tail = raw.replace(/^.*?\b(?:e-?mail(?: address)? is|it's|it is|that's|use)\s+/i, '');
  const m = normaliseEmail(tail).match(EMAIL_RE);
  return m ? m[0] : null;
}

export class FrontDeskScriptedAgent {
  constructor({ desk }) {
    this.desk = desk;
    // Plain JSON so the web chat can carry it between requests.
    this.st = { step: 'need', callAsks: 0 };
    this.n = 0;
  }

  async complete({ messages, onToken = () => {} }) {
    const out = this.next(messages);
    if (out.content) onToken(out.content);
    return { content: out.content ?? '', toolCalls: (out.tools ?? []).map((t) => ({ id: `fd_${++this.n}`, name: t.name, arguments: t.args ?? {} })) };
  }

  next(messages) {
    const last = messages[messages.length - 1];
    if (last.role === 'tool') return this.afterTool(JSON.parse(last.content));
    const raw = String(last.content || '');
    return this.turn(raw.toLowerCase(), raw);
  }

  service(id) {
    return this.desk.services.find((s) => s.id === id);
  }

  match(text) {
    let best = null;
    let score = 0;
    for (const s of this.desk.services) {
      const hits = (s.keywords ?? []).filter((k) => text.includes(k)).length;
      if (hits > score) {
        best = s;
        score = hits;
      }
    }
    return best;
  }

  turn(text, raw) {
    const st = this.st;
    if (/\b(real person|real human|are you (a )?(real|human|person|robot|bot|machine|ai)|(talking|speaking) to a (person|human|robot|bot|machine)|is this (a )?(robot|bot|machine|recording))\b/.test(text)) {
      return { content: "I'm Sarvin's automated assistant, not a person. I can still explain the services and prices, and Sarvin replies to everything in writing. What can I help with?" };
    }
    if (/\b(speak|talk) (to|with) (sarvin|someone|a person|a human)|\b(meeting|call me|phone call|zoom|call with)\b/.test(text) && st.step !== 'call_times') {
      st.callAsks += 1;
      if (st.callAsks === 1) {
        st.resume = st.step;
        st.step = 'call_offer';
        return { content: `Of course. Sarvin works mostly in writing, so the fastest route is an email reply within ${this.desk.replyWithin}. Would that work for you?` };
      }
      st.step = 'call_times';
      return { content: 'No problem, I can set up a short scheduled call. Which two or three times suit you, and in which time zone?' };
    }
    if (/\b(expensive|too much|cheaper|discount|budget is)\b/.test(text) && st.serviceId) {
      return { content: `I understand. The price is fixed, so there are no surprises, and the written consultation fee of ${this.desk.consultation.price} is credited if you go ahead. Would a smaller first step help?` };
    }

    switch (st.step) {
      case 'need': {
        const s = this.match(text);
        if (!s) return { content: 'Got it. Is this about UAE e-invoicing, WhatsApp follow-up for a clinic, or an app that needs fixing?' };
        st.serviceId = s.id;
        st.step = 'name';
        return {
          content: `Sure. ${s.what} Our ${s.name} is ${s.price}. May I take your name?`,
          tools: [{ name: 'save_lead', args: { need: raw.slice(0, 300), service_id: s.id } }],
        };
      }
      case 'name': {
        const name = raw.replace(/^(hi|hello|yes|sure|ok)[,.!\s]*/i, '').replace(/^(my name is|i am|i'm|it's|this is)\s+/i, '').replace(/[.!]$/, '').trim().split(/\s+/).slice(0, 3).join(' ');
        st.name = name;
        st.step = 'email';
        return { content: `Thanks, ${name.split(' ')[0]}. What's the best email for Sarvin to reply to? Please spell it for me.`, tools: [{ name: 'save_lead', args: { name } }] };
      }
      case 'email': {
        const email = findEmail(raw);
        if (!email) return { content: 'Sorry, could you spell the email once more?' };
        st.email = email;
        st.step = 'email_confirm';
        return { content: `I have ${st.email.split('').join(' ')}. Is that right?` };
      }
      case 'email_confirm':
        if (isNo(text)) {
          st.step = 'email';
          return { content: 'No problem, please spell it again.' };
        }
        st.step = 'close';
        return { tools: [{ name: 'save_lead', args: { email: st.email } }] };
      case 'close':
        if (isNo(text)) {
          st.step = 'anything_else';
          return { content: 'No problem at all. Sarvin can send a short written summary with the price instead. Is there anything else I can help with?', tools: [{ name: 'request_written_followup', args: { kind: 'summary' } }] };
        }
        if (/consult/.test(text)) return { tools: [{ name: 'request_written_followup', args: { kind: 'consultation' } }] };
        return { tools: [{ name: 'request_written_followup', args: { kind: 'service', service_id: st.serviceId } }] };
      case 'call_offer':
        if (isNo(text)) {
          st.step = 'call_times';
          return { content: 'No problem, I can set up a short scheduled call. Which two or three times suit you, and in which time zone?' };
        }
        st.step = st.resume === 'need' ? 'need' : st.resume;
        if (st.step === 'need') return { content: 'Great. So what would you like Sarvin to help with?' };
        return { content: 'Great, let\'s do it that way. ' + this.reprompt() };
      case 'call_times':
        if (!st.email) {
          st.pendingTimes = raw;
          st.step = 'email';
          return { content: 'Thanks. What email should Sarvin confirm the time to? Please spell it.' };
        }
        return { tools: [{ name: 'request_call', args: { preferred_times: raw } }] };
      case 'anything_else':
        if (isNo(text) || /\b(bye|goodbye|thanks|thank you)\b/.test(text)) {
          return { content: 'Thanks for calling ASAMENTIS. Have a lovely day!', tools: [{ name: 'end_call', args: { outcome: 'caller finished' } }] };
        }
        st.step = 'need';
        return this.turn(text, raw);
      default:
        return { content: 'Sorry, could you say that once more?' };
    }
  }

  reprompt() {
    const st = this.st;
    if (st.step === 'name') return 'May I take your name?';
    if (st.step === 'email') return "What's the best email for Sarvin to reply to?";
    return 'Shall I have Sarvin email you the scope and payment link?';
  }

  afterTool(result) {
    const st = this.st;
    if (!result.ok) {
      if (result.error === 'bad_email' || result.error === 'need_email') {
        st.step = 'email';
        return { content: 'Sorry, I need the full email address. Could you spell it again?' };
      }
      return { content: 'Sorry, something went wrong on my side. Could you say that again?' };
    }
    if (result.saved && st.step === 'close') {
      if (st.pendingTimes) {
        const t = st.pendingTimes;
        st.pendingTimes = null;
        st.step = 'anything_else';
        return { tools: [{ name: 'request_call', args: { preferred_times: t } }] };
      }
      return { content: `Perfect, thank you. Shall I have Sarvin email you a written scope and a secure payment link for the ${this.service(st.serviceId)?.name ?? 'service'}? Or, if you'd rather start smaller, a written consultation for ${this.desk.consultation.price}.` };
    }
    if (result.saved) return {};
    if (result.recorded) {
      st.step = 'anything_else';
      return { content: `${result.tell_caller} Is there anything else I can help with?` };
    }
    if (result.ending) return {};
    return {};
  }
}

function isNo(t) {
  return NO.test(t) && !YES.test(t.replace(/\bno problem\b/, ''));
}
