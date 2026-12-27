import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { localNow, addDays, weekdayOf, toMinutes, fromMinutes, splitStart, isValidStart } from './time.js';

export class BookingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// In-memory calendar for one small business. Emits "slotFreed" whenever an
// appointment is cancelled or moved, which is what drives the waitlist dialer.
export class Scheduler extends EventEmitter {
  constructor({ business, now = () => new Date(), appointments = [], waitlist = [] }) {
    super();
    this.business = business;
    this.now = now;
    this.appointments = appointments.map((a) => ({ status: 'booked', ...a }));
    this.waitlist = waitlist.map((w) => ({ status: 'waiting', ...w }));
  }

  get tz() {
    return this.business.timezone;
  }

  today() {
    return localNow(this.tz, this.now());
  }

  service(serviceId) {
    const s = this.business.services.find((x) => x.id === serviceId);
    if (!s) throw new BookingError('unknown_service', `Unknown service "${serviceId}".`);
    return s;
  }

  staffFor(serviceId) {
    return this.business.staff.filter((st) => st.services.includes(serviceId));
  }

  staffName(staffId) {
    return this.business.staff.find((s) => s.id === staffId)?.name ?? staffId;
  }

  activeAppointments() {
    return this.appointments.filter((a) => a.status === 'booked');
  }

  isFree(staffId, start, minutes, ignoreId = null) {
    const { date, time } = splitStart(start);
    const from = toMinutes(time);
    const to = from + minutes;
    return !this.activeAppointments().some((a) => {
      if (a.staffId !== staffId || a.id === ignoreId) return false;
      const other = splitStart(a.start);
      if (other.date !== date) return false;
      const aFrom = toMinutes(other.time);
      const aTo = aFrom + a.minutes;
      return from < aTo && aFrom < to;
    });
  }

  withinHours(start, minutes) {
    const { date, time } = splitStart(start);
    const hours = this.business.hours[weekdayOf(date)];
    if (!hours) return false;
    const from = toMinutes(time);
    return from >= toMinutes(hours[0]) && from + minutes <= toMinutes(hours[1]);
  }

  isInFuture(start) {
    const now = this.today();
    return start > `${now.date}T${now.time}`;
  }

  // Up to `limit` open slots for a service, starting at `date` (and `after`
  // time on that day), searching forward `days` days.
  findSlots({ serviceId, date, after = '00:00', staffId = null, limit = 3, days = 1 }) {
    const service = this.service(serviceId);
    const staff = this.staffFor(serviceId).filter((s) => !staffId || s.id === staffId);
    if (!staff.length) throw new BookingError('no_staff', `Nobody offers ${service.name} with that request.`);
    const results = [];
    const step = this.business.slotStepMinutes ?? 30;
    for (let i = 0; i < days && results.length < limit; i += 1) {
      const day = addDays(date, i);
      const hours = this.business.hours[weekdayOf(day)];
      if (!hours) continue;
      const start = Math.max(toMinutes(hours[0]), i === 0 ? toMinutes(after) : 0);
      const first = Math.ceil(start / step) * step;
      for (let m = first; m + service.minutes <= toMinutes(hours[1]); m += step) {
        const slot = `${day}T${fromMinutes(m)}`;
        if (!this.isInFuture(slot)) continue;
        const free = staff.find((st) => this.isFree(st.id, slot, service.minutes));
        if (free) {
          results.push({ start: slot, staffId: free.id, staffName: free.name, serviceId, minutes: service.minutes });
          if (results.length >= limit) break;
        }
      }
    }
    return results;
  }

  validateSlot(serviceId, start, staffId, ignoreId = null) {
    if (!isValidStart(start)) throw new BookingError('bad_time', 'Time must look like YYYY-MM-DDTHH:mm.');
    const service = this.service(serviceId);
    if (!this.isInFuture(start)) throw new BookingError('in_past', 'That time has already passed.');
    const horizon = addDays(this.today().date, this.business.bookingHorizonDays ?? 30);
    if (splitStart(start).date > horizon) throw new BookingError('too_far', 'That date is too far ahead to book.');
    if (!this.withinHours(start, service.minutes)) throw new BookingError('closed', 'The shop is closed at that time.');
    const candidates = this.staffFor(serviceId).filter((s) => !staffId || s.id === staffId);
    const free = candidates.find((st) => this.isFree(st.id, start, service.minutes, ignoreId));
    if (!free) throw new BookingError('slot_taken', 'That time is already taken.');
    return { service, staff: free };
  }

  book({ serviceId, start, staffId = null, customerName, customerPhone, source = 'phone' }) {
    if (!customerName) throw new BookingError('missing_name', 'A customer name is needed.');
    const { service, staff } = this.validateSlot(serviceId, start, staffId);
    const appt = {
      id: randomUUID().slice(0, 8),
      serviceId,
      serviceName: service.name,
      minutes: service.minutes,
      start,
      staffId: staff.id,
      staffName: staff.name,
      customerName,
      customerPhone: customerPhone ?? null,
      source,
      status: 'booked',
      createdAt: this.now().toISOString(),
    };
    this.appointments.push(appt);
    this.emit('booked', appt);
    return appt;
  }

  upcomingFor(phone) {
    const now = this.today();
    const nowKey = `${now.date}T${now.time}`;
    return this.activeAppointments()
      .filter((a) => a.customerPhone === phone && a.start > nowKey)
      .sort((a, b) => a.start.localeCompare(b.start));
  }

  get(id) {
    const appt = this.appointments.find((a) => a.id === id && a.status === 'booked');
    if (!appt) throw new BookingError('not_found', 'No active appointment with that reference.');
    return appt;
  }

  cancel(id, { reason = 'caller', notify = true } = {}) {
    const appt = this.get(id);
    appt.status = 'cancelled';
    appt.cancelReason = reason;
    const freed = { start: appt.start, staffId: appt.staffId, serviceId: appt.serviceId, minutes: appt.minutes };
    if (notify) this.emit('slotFreed', freed);
    return { appointment: appt, freed };
  }

  reschedule(id, newStart) {
    const appt = this.get(id);
    this.validateSlot(appt.serviceId, newStart, appt.staffId, appt.id);
    const freed = { start: appt.start, staffId: appt.staffId, serviceId: appt.serviceId, minutes: appt.minutes };
    appt.start = newStart;
    this.emit('slotFreed', freed);
    return { appointment: appt, freed };
  }

  joinWaitlist({ serviceId, date, customerName, customerPhone, earliest = null, latest = null }) {
    this.service(serviceId);
    if (!customerPhone) throw new BookingError('missing_phone', 'A phone number is needed to call back.');
    const entry = {
      id: randomUUID().slice(0, 8),
      serviceId,
      date,
      earliest,
      latest,
      customerName,
      customerPhone,
      status: 'waiting',
      createdAt: this.now().toISOString(),
    };
    this.waitlist.push(entry);
    return entry;
  }

  // Waiting entries a freed slot could serve, first come first served.
  // `skip` lets the dialer move past people who already said no to this slot.
  waitlistMatches(slot, skip = []) {
    const { date, time } = splitStart(slot.start);
    const staffServices = this.business.staff.find((s) => s.id === slot.staffId)?.services ?? [];
    return this.waitlist.filter((w) => {
      if (w.status !== 'waiting' || skip.includes(w.id)) return false;
      if (w.date !== date) return false;
      if (!staffServices.includes(w.serviceId)) return false;
      const need = this.service(w.serviceId).minutes;
      if (need > slot.minutes && !this.isFree(slot.staffId, slot.start, need)) return false;
      if (w.earliest && time < w.earliest) return false;
      if (w.latest && time > w.latest) return false;
      return true;
    });
  }

  markWaitlist(id, status) {
    const w = this.waitlist.find((x) => x.id === id);
    if (w) w.status = status;
    return w;
  }
}
