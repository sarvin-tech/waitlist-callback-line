import { addDays, weekdayOf } from '../time.js';

// A deterministic, rule-based stand-in for the language model. It speaks the
// same tool protocol as the real agent, so the whole call pipeline (relay
// messages, tool execution, waitlist dialing, confirmations) can be run and
// tested offline without an API key. It is intentionally simple; a real call
// should run with LLM_PROVIDER=openai-compatible.
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const YES = /\b(yes|yeah|yep|yup|sure|ok|okay|correct|that works|perfect|sounds good|please do|go ahead|do it)\b/;
const NO = /\b(no|nope|not really|don't|do not|never mind)\b/;

export class ScriptedAgent {
  constructor({ today, mode = 'inbound', offer = null }) {
    this.today = today; // () => { date, time, weekday }
    this.mode = mode;
    this.offer = offer;
    this.st = { step: 'start' };
    this.callCounter = 0;
  }

  async complete({ messages, onToken = () => {} }) {
    const out = this.next(messages);
    if (out.content) onToken(out.content);
    return { content: out.content ?? '', toolCalls: (out.tools ?? []).map((t) => this.call(t.name, t.args)) };
  }

  call(name, args = {}) {
    this.callCounter += 1;
    this.st.lastTool = name;
    return { id: `call_${this.callCounter}`, name, arguments: args };
  }

  next(messages) {
    const last = messages[messages.length - 1];
    if (last.role === 'tool') return this.afterTool(JSON.parse(last.content));
    const text = String(last.content || '').toLowerCase();
    return this.mode === 'waitlist-offer' ? this.offerTurn(text) : this.inboundTurn(text, last.content || '');
  }

  // ---------- outbound waitlist offer ----------
  offerTurn(text) {
    if (isYes(text)) return { tools: [{ name: 'accept_offer' }] };
    if (isNo(text)) {
      const keep = !/\b(remove|take me off|stop)\b/.test(text);
      this.st.keep = keep;
      return { tools: [{ name: 'decline_offer', args: { keep_waiting: keep } }] };
    }
    return { content: `Sorry, I missed that. Would you like the ${this.offer?.spokenTime} slot? Say yes or no, or press 1 for yes and 2 for no.` };
  }

  // ---------- inbound booking line ----------
  inboundTurn(text, raw) {
    const st = this.st;
    if (/\b(person|human|someone real|manager|real person|staff member)\b/.test(text)) {
      return { content: 'Sure, let me get someone from the shop for you.', tools: [{ name: 'transfer_to_human', args: { reason: 'caller asked for a person' } }] };
    }
    if (st.step === 'anything_else' && (isNo(text) || /\b(bye|that's all|nothing else)\b/.test(text))) {
      return { content: 'Thanks for calling. Have a great day!', tools: [{ name: 'end_call' }] };
    }
    if (/\b(bye|goodbye)\b/.test(text)) {
      return { content: 'Thanks for calling. Goodbye!', tools: [{ name: 'end_call' }] };
    }

    // Step-specific answers first.
    switch (st.step) {
      case 'choose_slot': {
        const pick = this.pickSlot(text, st.slots);
        if (pick) {
          st.slot = pick;
          st.name ??= extractName(raw);
          return this.askNameOrConfirm();
        }
        if (isNo(text)) {
          st.step = 'offer_waitlist';
          return { content: 'No problem. Would you like me to put you on the waitlist for that day? If a spot opens up, I will call you.' };
        }
        break;
      }
      case 'ask_name': {
        st.name = extractName(raw) || raw.trim().split(/\s+/)[0];
        return st.intent === 'waitlist' ? this.joinWaitlist() : this.confirmBooking();
      }
      case 'confirm_book':
        if (isYes(text)) {
          return {
            tools: [
              { name: st.intent === 'reschedule' ? 'reschedule_appointment' : 'book_appointment', args: st.intent === 'reschedule'
                ? { appointment_id: st.appt.id, new_start: st.slot.start }
                : { service_id: st.service, start: st.slot.start, staff_id: st.slot.staffId, customer_name: st.name } },
            ],
          };
        }
        if (isNo(text)) {
          st.step = 'choose_slot';
          return { content: 'Okay. Which of the other times would suit you better, or should I look at another day?' };
        }
        break;
      case 'confirm_cancel':
        if (isYes(text)) return { tools: [{ name: 'cancel_appointment', args: { appointment_id: st.appt.id } }] };
        if (isNo(text)) {
          st.step = 'anything_else';
          return { content: 'Okay, I have left it as it is. Anything else I can help with?' };
        }
        break;
      case 'offer_waitlist':
        if (isYes(text)) {
          st.intent = 'waitlist';
          if (!st.name) {
            st.step = 'ask_name';
            return { content: 'Sure. What name should I put down?' };
          }
          return this.joinWaitlist();
        }
        if (isNo(text)) {
          st.step = 'anything_else';
          return { content: 'Alright. Is there anything else I can do for you?' };
        }
        break;
      default:
        break;
    }

    // Fresh request or extra details.
    if (/\bcancel\b/.test(text)) {
      st.intent = 'cancel';
      return { content: 'Let me look up your booking.', tools: [{ name: 'list_my_appointments' }] };
    }
    if (/\b(reschedule|move|change)\b/.test(text)) {
      st.intent = 'reschedule';
      Object.assign(st, parseDateTime(text, this.today()));
      return { content: 'Let me find your booking.', tools: [{ name: 'list_my_appointments' }] };
    }
    if (/\bwait ?list\b/.test(text)) st.intent = 'waitlist-ask';
    st.intent ??= 'book';
    const service = parseService(text);
    if (service) st.service = service;
    const name = extractName(raw);
    if (name) st.name = name;
    const dt = parseDateTime(text, this.today());
    if (dt.date) st.date = dt.date;
    if (dt.after) st.after = dt.after;

    if (st.intent === 'reschedule' && st.appt && st.date) return this.search(st.appt.serviceId, st.appt.staffId);
    if (!st.service) {
      st.step = 'ask_service';
      return { content: 'Happy to help. Is that a haircut, a beard trim, both, or a kids haircut?' };
    }
    if (!st.date) {
      st.step = 'ask_date';
      return { content: 'What day works for you?' };
    }
    return this.search(st.service);
  }

  search(serviceId, staffId) {
    const st = this.st;
    const args = { service_id: serviceId, date: st.date, after: st.after ?? '00:00' };
    if (staffId) args.staff_id = staffId;
    return { content: 'One moment while I check.', tools: [{ name: 'find_open_slots', args }] };
  }

  askNameOrConfirm() {
    const st = this.st;
    if (!st.name && st.intent !== 'reschedule') {
      st.step = 'ask_name';
      return { content: 'Great. And what name should I put the booking under?' };
    }
    return this.confirmBooking();
  }

  confirmBooking() {
    const st = this.st;
    st.step = 'confirm_book';
    const who = st.slot.staffName ? ` with ${st.slot.staffName}` : '';
    return { content: `So that is ${st.slot.spoken}${who}. Shall I lock it in?` };
  }

  joinWaitlist() {
    const st = this.st;
    const args = { service_id: st.service, date: st.date, customer_name: st.name };
    if (st.after && st.after !== '00:00') args.earliest = st.after;
    return { tools: [{ name: 'join_waitlist', args }] };
  }

  pickSlot(text, slots = []) {
    if (!slots.length) return null;
    if (/\b(first|earliest|1st)\b/.test(text)) return slots[0];
    if (/\b(second|2nd|middle)\b/.test(text)) return slots[1] ?? null;
    if (/\b(third|3rd|last|latest)\b/.test(text)) return slots[slots.length - 1];
    const t = parseTime(text);
    if (t) return slots.find((s) => s.start.endsWith(`T${t}`)) ?? null;
    if (isYes(text) && slots.length === 1) return slots[0];
    return null;
  }

  // ---------- reading tool results ----------
  afterTool(r) {
    const st = this.st;
    switch (st.lastTool) {
      case 'find_open_slots': {
        if (!r.ok) {
          st.step = 'ask_date';
          return { content: `${r.message} Which other day would work?` };
        }
        if (!r.slots.length) {
          st.step = 'offer_waitlist';
          return { content: 'That day is fully booked, I am afraid. I can put you on the waitlist and call you the moment a spot opens. Would you like that?' };
        }
        st.slots = r.slots;
        st.step = 'choose_slot';
        if (r.slots.length === 1) return { content: `The only opening is ${r.slots[0].spoken} with ${r.slots[0].staffName}. Does that work?` };
        const list = r.slots.map((s) => s.spoken.split(' at ')[1]).join(', ');
        return { content: `I have ${list} on ${r.slots[0].spoken.split(' at ')[0]}. Which one would you like?` };
      }
      case 'book_appointment':
      case 'reschedule_appointment': {
        if (!r.ok) {
          st.step = 'ask_date';
          return { content: `${r.message} Would you like me to look at another time?` };
        }
        st.step = 'anything_else';
        const sent = r.confirmation?.sent ? ' I have sent you a confirmation message.' : '';
        const verb = st.lastTool === 'book_appointment' ? 'You are booked' : 'Done, you are now';
        return { content: `${verb} for ${r.appointment.spoken} with ${r.appointment.with}.${sent} Anything else?` };
      }
      case 'list_my_appointments': {
        const appts = r.appointments ?? [];
        if (!appts.length) {
          st.step = 'anything_else';
          return { content: 'I could not find an upcoming booking for the number you are calling from. Is there anything else I can help with?' };
        }
        st.appt = { ...appts[0], serviceId: undefined };
        st.appt.serviceId = serviceIdFromName(appts[0].service);
        st.appt.staffId = undefined;
        if (st.intent === 'cancel') {
          st.step = 'confirm_cancel';
          return { content: `I see your ${appts[0].service} on ${appts[0].spoken}. Do you want me to cancel it?` };
        }
        st.service = st.appt.serviceId;
        if (st.date) return this.search(st.appt.serviceId);
        st.step = 'ask_date';
        return { content: `I see your ${appts[0].service} on ${appts[0].spoken}. Which day would you like to move it to?` };
      }
      case 'cancel_appointment':
        st.step = 'anything_else';
        if (!r.ok) return { content: `${r.message} Anything else?` };
        return { content: 'That is cancelled. Thanks for letting us know, it frees the spot for someone else. Anything else?' };
      case 'join_waitlist':
        st.step = 'anything_else';
        if (!r.ok) return { content: `${r.message} Anything else?` };
        return { content: 'You are on the waitlist. If a spot opens that day, I will call this number. Anything else?' };
      case 'accept_offer':
        if (!r.ok) return { content: `Sorry, that spot was just taken. I will keep you on the waitlist. Goodbye!`, tools: [{ name: 'end_call' }] };
        return {
          content: `Wonderful, you are booked for ${r.appointment.spoken}.${r.confirmation?.sent ? ' A confirmation is on its way.' : ''} See you then. Goodbye!`,
          tools: [{ name: 'end_call' }],
        };
      case 'decline_offer':
        return {
          content: this.st.keep === false ? 'Okay, I have taken you off the waitlist. Goodbye!' : 'No problem, you stay on the waitlist. Goodbye!',
          tools: [{ name: 'end_call' }],
        };
      default:
        return { content: '' };
    }
  }
}

function isYes(t) {
  return YES.test(t) || /pressed 1\b/.test(t);
}
function isNo(t) {
  return (NO.test(t) && !YES.test(t)) || /pressed 2\b/.test(t);
}

export function parseService(t) {
  if (/\bbeard\b/.test(t) && /\b(hair|haircut|cut)\b/.test(t)) return 'haircut-beard';
  if (/\bbeard\b/.test(t)) return 'beard';
  if (/\b(kid|kids|son|daughter|child|children)\b/.test(t)) return 'kids-cut';
  if (/\b(hair|haircut|cut|trim)\b/.test(t)) return 'haircut';
  return null;
}

function serviceIdFromName(name = '') {
  return parseService(name.toLowerCase()) ?? 'haircut';
}

export function parseTime(t) {
  const m = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=\W|$)/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) return null;
  const ap = m[3]?.replace(/\./g, '');
  if (!ap && !m[2] && !/\b(at|around|after|for)\s+\d/.test(t)) return null; // a lone number is not a time
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (!ap && h >= 1 && h <= 7) h += 12; // "at 3" in a barbershop means 3 PM
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function parseDateTime(t, today) {
  const out = {};
  if (/\btoday\b/.test(t)) out.date = today.date;
  else if (/\btomorrow\b/.test(t)) out.date = addDays(today.date, 1);
  else {
    const idx = WEEKDAYS.findIndex((d) => new RegExp(`\\b${d}\\b`).test(t));
    if (idx >= 0) {
      const cur = WEEKDAYS.indexOf(fullDay(weekdayOf(today.date)));
      let diff = (idx - cur + 7) % 7;
      if (diff === 0 || /\bnext\b/.test(t)) diff = diff === 0 ? 7 : diff;
      out.date = addDays(today.date, diff);
    }
  }
  const time = parseTime(t);
  if (time) out.after = time;
  else if (/\bmorning\b/.test(t)) out.after = '09:00';
  else if (/\bafternoon\b/.test(t)) out.after = '12:00';
  else if (/\bevening\b/.test(t)) out.after = '16:00';
  return out;
}

function fullDay(short) {
  return WEEKDAYS.find((d) => d.startsWith(short));
}

const NOT_NAMES = new Set(['looking', 'calling', 'trying', 'here', 'just', 'not', 'fine', 'good', 'okay', 'ok', 'sorry', 'free', 'about', 'for', 'a', 'the', 'me']);
export function extractName(raw) {
  const m = raw.match(/\b(?:my name is|name's|this is|it's|it is|i am|i'm)\s+([a-z][a-z'-]+)/i);
  if (!m || NOT_NAMES.has(m[1].toLowerCase())) return null;
  return m[1][0].toUpperCase() + m[1].slice(1);
}
