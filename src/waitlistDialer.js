import { randomUUID } from 'node:crypto';
import { localNow, toMinutes, spoken } from './time.js';

// When a slot frees up, call the first matching person on the waitlist and
// offer it. If they say no, don't pick up, or the slot is gone, move on to
// the next person. Only one offer per slot is live at a time.
export class WaitlistDialer {
  constructor({ scheduler, calls, publicUrl, log = () => {}, now = () => new Date() }) {
    this.scheduler = scheduler;
    this.calls = calls;
    this.publicUrl = publicUrl;
    this.log = log;
    this.now = now;
    this.offers = new Map();
    scheduler.on('slotFreed', (slot) => {
      this.offerSlot(slot).catch((err) => this.log('waitlist offer failed', err.message));
    });
  }

  inCallWindow() {
    const window = this.scheduler.business.outboundCallWindow ?? ['09:00', '20:00'];
    const { time } = localNow(this.scheduler.tz, this.now());
    const t = toMinutes(time);
    return t >= toMinutes(window[0]) && t < toMinutes(window[1]);
  }

  async offerSlot(slot, skip = []) {
    if (!this.scheduler.isFree(slot.staffId, slot.start, slot.minutes)) {
      this.log('slot already re-booked, no offer needed', slot.start);
      return null;
    }
    if (!this.inCallWindow()) {
      this.log('outside outbound call window, not calling', slot.start);
      return null;
    }
    const [entry] = this.scheduler.waitlistMatches(slot, skip);
    if (!entry) {
      this.log('no waitlist match for', slot.start);
      return null;
    }
    const offer = {
      id: randomUUID().slice(0, 8),
      slot,
      entryId: entry.id,
      customerName: entry.customerName,
      customerPhone: entry.customerPhone,
      serviceId: entry.serviceId,
      skip: [...skip, entry.id],
      status: 'calling',
      spokenTime: spoken(slot.start),
    };
    this.offers.set(offer.id, offer);
    this.scheduler.markWaitlist(entry.id, 'offered');
    const call = await this.calls.create({
      to: entry.customerPhone,
      url: `${this.publicUrl}/voice/outbound?offer=${offer.id}`,
      statusCallback: `${this.publicUrl}/voice/status?offer=${offer.id}`,
    });
    offer.callSid = call.sid;
    this.log('calling waitlist', entry.customerName, 'for', slot.start);
    return offer;
  }

  get(offerId) {
    return this.offers.get(offerId) ?? null;
  }

  accept(offerId) {
    const offer = this.get(offerId);
    if (!offer || offer.status !== 'calling') throw new Error('This offer is no longer open.');
    const appt = this.scheduler.book({
      serviceId: offer.serviceId,
      start: offer.slot.start,
      staffId: offer.slot.staffId,
      customerName: offer.customerName,
      customerPhone: offer.customerPhone,
      source: 'waitlist-callback',
    });
    offer.status = 'accepted';
    this.scheduler.markWaitlist(offer.entryId, 'booked');
    return appt;
  }

  async decline(offerId, { keepWaiting = true } = {}) {
    const offer = this.get(offerId);
    if (!offer || offer.status !== 'calling') return null;
    offer.status = 'declined';
    this.scheduler.markWaitlist(offer.entryId, keepWaiting ? 'waiting' : 'removed');
    return this.offerSlot(offer.slot, offer.skip);
  }

  // Twilio status callback: a call that ended without a yes passes the slot on.
  async callEnded(offerId, callStatus) {
    const offer = this.get(offerId);
    if (!offer || offer.status !== 'calling') return null;
    offer.status = `ended:${callStatus}`;
    this.scheduler.markWaitlist(offer.entryId, 'waiting');
    return this.offerSlot(offer.slot, offer.skip);
  }
}
