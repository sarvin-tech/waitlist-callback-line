import { spoken } from './time.js';
import { BookingError } from './scheduler.js';

// Tool definitions in the JSON-schema shape most chat-completion APIs accept.
// The same list drives the offline scripted agent, so behaviour stays aligned.
export function toolDefinitions({ mode }) {
  const common = [
    {
      name: 'find_open_slots',
      description: 'List up to 3 open times for a service, starting from a date (and optional earliest time).',
      parameters: {
        type: 'object',
        properties: {
          service_id: { type: 'string', description: 'Service id from the menu.' },
          date: { type: 'string', description: 'YYYY-MM-DD in the shop timezone.' },
          after: { type: 'string', description: 'Earliest time HH:mm on that date. Optional.' },
          staff_id: { type: 'string', description: 'Only this barber. Optional.' },
          days: { type: 'integer', description: 'How many days forward to search, 1-7. Default 1.' },
        },
        required: ['service_id', 'date'],
      },
    },
    {
      name: 'book_appointment',
      description: 'Book a confirmed time. Only call after the caller clearly agreed to this exact time.',
      parameters: {
        type: 'object',
        properties: {
          service_id: { type: 'string' },
          start: { type: 'string', description: 'YYYY-MM-DDTHH:mm in the shop timezone.' },
          staff_id: { type: 'string' },
          customer_name: { type: 'string' },
        },
        required: ['service_id', 'start', 'customer_name'],
      },
    },
    {
      name: 'list_my_appointments',
      description: "List the caller's upcoming appointments, found by their caller ID.",
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'cancel_appointment',
      description: 'Cancel one of the caller\'s appointments by id. Confirm with the caller first.',
      parameters: {
        type: 'object',
        properties: { appointment_id: { type: 'string' } },
        required: ['appointment_id'],
      },
    },
    {
      name: 'reschedule_appointment',
      description: "Move one of the caller's appointments to a new time the caller agreed to.",
      parameters: {
        type: 'object',
        properties: { appointment_id: { type: 'string' }, new_start: { type: 'string' } },
        required: ['appointment_id', 'new_start'],
      },
    },
    {
      name: 'join_waitlist',
      description: 'Put the caller on the waitlist for a day when nothing suitable is open. We call them if a slot frees up.',
      parameters: {
        type: 'object',
        properties: {
          service_id: { type: 'string' },
          date: { type: 'string' },
          earliest: { type: 'string', description: 'HH:mm, optional' },
          latest: { type: 'string', description: 'HH:mm, optional' },
          customer_name: { type: 'string' },
        },
        required: ['service_id', 'date', 'customer_name'],
      },
    },
    {
      name: 'transfer_to_human',
      description: 'Hand the call to a person at the shop when the caller asks for one or the request is out of scope.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
    },
    {
      name: 'end_call',
      description: 'Hang up after the goodbye has been said.',
      parameters: { type: 'object', properties: {} },
    },
  ];
  if (mode !== 'waitlist-offer') return common;
  return [
    {
      name: 'accept_offer',
      description: 'The person said yes to the offered slot. Books it.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'decline_offer',
      description: 'The person said no. keep_waiting=false if they no longer want to be on the waitlist.',
      parameters: { type: 'object', properties: { keep_waiting: { type: 'boolean' } } },
    },
    ...common.filter((t) => ['end_call', 'transfer_to_human'].includes(t.name)),
  ];
}

// Runs tools against the scheduler. Every result is a small JSON object the
// model can read back, with an `ok` flag and a `say` hint for the voice.
export class ToolRunner {
  constructor({ scheduler, dialer, messages, session, log = () => {} }) {
    this.scheduler = scheduler;
    this.dialer = dialer;
    this.messages = messages;
    this.session = session;
    this.log = log;
  }

  async run(name, args = {}) {
    try {
      const out = await this.dispatch(name, args);
      return { ok: true, ...out };
    } catch (err) {
      if (err instanceof BookingError) return { ok: false, error: err.code, message: err.message };
      this.log('tool error', name, err);
      return { ok: false, error: 'internal', message: err.message };
    }
  }

  async dispatch(name, a) {
    const s = this.scheduler;
    const caller = this.session.callerPhone;
    switch (name) {
      case 'find_open_slots': {
        const days = Math.min(Math.max(Number(a.days) || 1, 1), 7);
        const slots = s.findSlots({
          serviceId: a.service_id,
          date: a.date,
          after: a.after || '00:00',
          staffId: a.staff_id || null,
          days,
        });
        return { slots: slots.map((x) => ({ ...x, spoken: spoken(x.start) })) };
      }
      case 'book_appointment': {
        const appt = s.book({
          serviceId: a.service_id,
          start: a.start,
          staffId: a.staff_id || null,
          customerName: a.customer_name,
          customerPhone: caller,
        });
        const confirmation = await this.confirm(appt, 'booked');
        return { appointment: brief(appt), confirmation };
      }
      case 'list_my_appointments': {
        if (!caller) return { appointments: [], note: 'Caller ID is hidden; ask for the name and transfer if needed.' };
        return { appointments: s.upcomingFor(caller).map(brief) };
      }
      case 'cancel_appointment': {
        this.assertOwns(a.appointment_id);
        const { appointment } = s.cancel(a.appointment_id);
        const confirmation = await this.confirm(appointment, 'cancelled');
        return { appointment: brief(appointment), confirmation, waitlist: 'Freed slot is being offered to the waitlist.' };
      }
      case 'reschedule_appointment': {
        this.assertOwns(a.appointment_id);
        const { appointment } = s.reschedule(a.appointment_id, a.new_start);
        const confirmation = await this.confirm(appointment, 'moved');
        return { appointment: brief(appointment), confirmation };
      }
      case 'join_waitlist': {
        const entry = s.joinWaitlist({
          serviceId: a.service_id,
          date: a.date,
          earliest: a.earliest || null,
          latest: a.latest || null,
          customerName: a.customer_name,
          customerPhone: caller,
        });
        return { waitlist_id: entry.id, date: entry.date };
      }
      case 'accept_offer': {
        const appt = this.dialer.accept(this.session.offerId);
        const confirmation = await this.confirm(appt, 'booked');
        return { appointment: brief(appt), confirmation };
      }
      case 'decline_offer': {
        await this.dialer.decline(this.session.offerId, { keepWaiting: a.keep_waiting !== false });
        return { declined: true };
      }
      case 'transfer_to_human':
        this.session.requestEnd({ reasonCode: 'live-agent-handoff', reason: a.reason || 'caller asked' });
        return { transferring: true };
      case 'end_call':
        this.session.requestEnd({ reasonCode: 'done' });
        return { ending: true };
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  assertOwns(id) {
    const appt = this.scheduler.get(id);
    if (!this.session.callerPhone || appt.customerPhone !== this.session.callerPhone) {
      throw new BookingError('not_yours', 'That appointment is not linked to the number you are calling from.');
    }
  }

  async confirm(appt, verb) {
    if (!appt.customerPhone || !this.messages) return null;
    const body =
      verb === 'cancelled'
        ? `${this.scheduler.business.name}: your ${appt.serviceName} on ${spoken(appt.start)} is cancelled.`
        : `${this.scheduler.business.name}: ${appt.serviceName} with ${appt.staffName}, ${spoken(appt.start)}. Ref ${appt.id}. Reply or call to change it.`;
    try {
      const res = await this.messages.create({ to: appt.customerPhone, body, channel: 'whatsapp' });
      return { sent: true, channel: res.channel };
    } catch (err) {
      this.log('confirmation message failed', err.message);
      return { sent: false };
    }
  }
}

function brief(a) {
  return {
    id: a.id,
    service: a.serviceName,
    start: a.start,
    spoken: spoken(a.start),
    with: a.staffName,
    name: a.customerName,
  };
}
