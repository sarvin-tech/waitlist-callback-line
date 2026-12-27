// Tools for the front desk. They only collect and record: nothing is charged
// or promised here. At the end of the conversation the lead is emailed to
// Sarvin as a summary.

export function frontDeskTools(desk) {
  const ids = desk.services.map((s) => s.id);
  return [
    {
      name: 'save_lead',
      description: 'Save what you have learned about the caller. Call it as soon as you have any new detail; fields you leave out are kept.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Caller name.' },
          email: { type: 'string', description: 'Email address, confirmed with the caller.' },
          company: { type: 'string' },
          country: { type: 'string' },
          need: { type: 'string', description: 'One or two sentences: what they need and why.' },
          service_id: { type: 'string', enum: ids, description: 'The service that fits best.' },
          budget: { type: 'string' },
          timeline: { type: 'string' },
          notes: { type: 'string', description: 'Objections, questions, anything Sarvin should know.' },
        },
      },
    },
    {
      name: 'request_written_followup',
      description: 'The caller agreed to a written next step: the scope and payment link for a service, the paid written consultation, or a free written summary.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['service', 'consultation', 'summary'], description: 'service = scope and payment link for service_id; consultation = paid written consultation; summary = free written summary with prices.' },
          service_id: { type: 'string', enum: ids },
          topic: { type: 'string', description: 'What the written reply should cover.' },
        },
        required: ['kind'],
      },
    },
    {
      name: 'request_call',
      description: 'Only after a written follow-up was offered and the caller still wants to speak with Sarvin: record the times that suit them for a short scheduled call.',
      parameters: {
        type: 'object',
        properties: {
          preferred_times: { type: 'string', description: 'Two or three times that suit the caller.' },
          timezone: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['preferred_times'],
      },
    },
    {
      name: 'end_call',
      description: 'End the conversation after the goodbye has been said.',
      parameters: { type: 'object', properties: { outcome: { type: 'string', description: 'One line: how the conversation ended.' } } },
    },
  ];
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FIELDS = ['name', 'email', 'company', 'country', 'need', 'service_id', 'budget', 'timeline'];

export function emptyLead() {
  return { followup: null, call: null, outcome: null };
}

export class FrontDeskRunner {
  constructor({ desk, session, lead = emptyLead(), log = () => {} }) {
    this.desk = desk;
    this.session = session;
    this.lead = lead;
    this.log = log;
  }

  async run(name, args = {}) {
    try {
      return { ok: true, ...this.dispatch(name, args ?? {}) };
    } catch (err) {
      if (err.code) return { ok: false, error: err.code, message: err.message };
      this.log('tool error', name, err);
      return { ok: false, error: 'internal', message: err.message };
    }
  }

  dispatch(name, a) {
    const lead = this.lead;
    switch (name) {
      case 'save_lead': {
        if (a.email !== undefined && a.email !== '') {
          const email = normaliseEmail(a.email);
          if (!EMAIL.test(email)) throw fail('bad_email', 'That does not look like a full email address. Ask the caller to spell it again.');
          // Only keep an address the caller actually said or typed, never a guess.
          if (!this.callerSaid(email)) throw fail('unconfirmed_email', 'The caller has not given this email address. Ask them for it and wait for their answer.');
          a.email = email;
        }
        if (a.service_id && !this.service(a.service_id)) throw fail('unknown_service', 'Unknown service id.');
        if (clean(a.name) && !this.callerSaidName(clean(a.name))) delete a.name;
        for (const f of FIELDS) if (clean(a[f])) lead[f] = clean(a[f]);
        if (clean(a.notes)) lead.notes = [lead.notes, clean(a.notes)].filter(Boolean).join(' | ');
        return { saved: true, missing: ['name', 'email', 'need'].filter((f) => !lead[f]) };
      }
      case 'request_written_followup': {
        if (!lead.email) throw fail('need_email', 'Ask for the caller\'s email address first and save it with save_lead.');
        const kind = ['service', 'consultation', 'summary'].includes(a.kind) ? a.kind : 'summary';
        const service = this.service(a.service_id || lead.service_id);
        if (service) lead.service_id ??= service.id;
        const c = this.desk.consultation;
        const price = kind === 'consultation' ? c.price : kind === 'service' ? service?.price ?? null : null;
        lead.followup = { kind, service_id: service?.id ?? null, topic: clean(a.topic) || null, price };
        return {
          recorded: true,
          tell_caller: `Sarvin will email ${lead.email} within ${this.desk.replyWithin}${kind === 'summary' ? ' with a short written summary and prices' : ' with a written scope and a secure payment link'}.`,
        };
      }
      case 'request_call': {
        if (!clean(a.preferred_times)) throw fail('need_times', 'Ask which times suit the caller.');
        if (!lead.email) throw fail('need_email', 'Ask for an email address first so Sarvin can confirm the time.');
        lead.call = { preferred_times: clean(a.preferred_times), timezone: clean(a.timezone) || null, reason: clean(a.reason) || null };
        return { recorded: true, tell_caller: `Sarvin will confirm one of those times by email to ${lead.email}.` };
      }
      case 'end_call':
        // Only a caller who said goodbye (or a silent line) ends the call:
        // "I don't want a call" means "write to me", not "hang up".
        if (this.session.transcript && !this.callerSaidBye()) throw fail('not_done', 'The caller has not said goodbye. Keep helping; end only after they say bye or that they are done.');
        lead.outcome = clean(a.outcome) || lead.outcome || 'ended';
        this.session.requestEnd({ reasonCode: 'done' });
        return { ending: true };
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  callerSaidBye() {
    const last = (this.session.transcript ?? []).filter((t) => t.who === 'caller').at(-1)?.text ?? '';
    if (/\[(silence|no answer)/i.test(last)) return true;
    return /\b(bye|goodbye|good bye|that's all|that is all|that's it|nothing else|no thanks|talk later|have a (good|nice|great))\b/i.test(last)
      || /(görüşürüz|hoşça ?kal|iyi günler|iyi akşamlar|teşekkürler,? bu kadar|başka bir şey yok|tschüss|auf wiederhören|auf wiedersehen|schönen tag|مع السلامة|وداعا|شكرا،? هذا كل شيء)/i.test(last);
  }

  callerWords() {
    return (this.session.transcript ?? []).filter((t) => t.who === 'caller').map((t) => t.text);
  }

  // True when the email can be read out of something the caller said, spoken
  // ("sam at example dot com") or typed. Without a transcript (unit use) the
  // check is skipped.
  callerSaid(email) {
    const words = this.callerWords();
    if (!this.session.transcript) return true;
    const target = email.replace(/[^a-z0-9]/g, '');
    return words.some((w) => normaliseEmail(w).replace(/[^a-z0-9]/g, '').includes(target) || w.toLowerCase().replace(/[^a-z0-9]/g, '').includes(target));
  }

  callerSaidName(name) {
    if (!this.session.transcript) return true;
    const said = this.callerWords().join(' ').toLowerCase();
    return name.toLowerCase().split(/\s+/).some((part) => part.length > 1 && said.includes(part));
  }

  service(id) {
    return this.desk.services.find((s) => s.id === id) ?? null;
  }
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const clean = (v) => (typeof v === 'string' ? v.trim().slice(0, 500) : v == null ? '' : String(v).trim().slice(0, 500));

// "sam dot lee at example dot com" -> "sam.lee@example.com"
export function normaliseEmail(raw) {
  return String(raw)
    .toLowerCase()
    .replace(/\s+at\s+/g, '@')
    .replace(/\s+dot\s+/g, '.')
    .replace(/\s+(underscore)\s+/g, '_')
    .replace(/\s+(dash|hyphen)\s+/g, '-')
    .replace(/[\s,]+/g, '')
    .replace(/\.$/, '');
}
