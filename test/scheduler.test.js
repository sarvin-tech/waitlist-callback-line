import test from 'node:test';
import assert from 'node:assert/strict';
import { makeScheduler } from './helpers.js';

test('finds open slots after now and skips booked ones', () => {
  const s = makeScheduler();
  const slots = s.findSlots({ serviceId: 'beard', date: '2027-01-11' });
  assert.equal(slots[0].start, '2027-01-11T10:30'); // 10:00 is "now", not in the future
  s.book({ serviceId: 'beard', start: '2027-01-11T10:30', customerName: 'A', customerPhone: '+1' });
  assert.equal(s.findSlots({ serviceId: 'beard', date: '2027-01-11' })[0].start, '2027-01-11T11:00');
});

test('two barbers can share a haircut slot, the third request is refused', () => {
  const s = makeScheduler();
  s.book({ serviceId: 'haircut', start: '2027-01-12T15:00', customerName: 'A' });
  s.book({ serviceId: 'haircut', start: '2027-01-12T15:00', customerName: 'B' });
  assert.throws(() => s.book({ serviceId: 'haircut', start: '2027-01-12T15:00', customerName: 'C' }), { code: 'slot_taken' });
});

test('rejects closed days, past times, bad formats and far dates', () => {
  const s = makeScheduler();
  assert.throws(() => s.book({ serviceId: 'haircut', start: '2027-01-17T12:00', customerName: 'A' }), { code: 'closed' }); // Sunday
  assert.throws(() => s.book({ serviceId: 'haircut', start: '2027-01-11T09:00', customerName: 'A' }), { code: 'in_past' });
  assert.throws(() => s.book({ serviceId: 'haircut', start: 'tomorrow 3pm', customerName: 'A' }), { code: 'bad_time' });
  assert.throws(() => s.book({ serviceId: 'haircut', start: '2027-03-01T12:00', customerName: 'A' }), { code: 'too_far' });
  assert.throws(() => s.book({ serviceId: 'haircut', start: '2027-01-12T18:45', customerName: 'A' }), { code: 'closed' }); // runs past closing
});

test('a 60 minute service needs two free half hours with the same barber', () => {
  const s = makeScheduler();
  s.book({ serviceId: 'beard', start: '2027-01-12T15:30', staffId: 'emre', customerName: 'A' });
  assert.throws(() => s.book({ serviceId: 'haircut-beard', start: '2027-01-12T15:00', customerName: 'B' }), { code: 'slot_taken' });
});

test('cancel and reschedule emit slotFreed', () => {
  const s = makeScheduler();
  const freed = [];
  s.on('slotFreed', (x) => freed.push(x.start));
  const a = s.book({ serviceId: 'haircut', start: '2027-01-12T15:00', customerName: 'A', customerPhone: '+1' });
  s.reschedule(a.id, '2027-01-12T16:00');
  s.cancel(a.id);
  assert.deepEqual(freed, ['2027-01-12T15:00', '2027-01-12T16:00']);
  assert.throws(() => s.cancel(a.id), { code: 'not_found' });
});

test('waitlist matching respects date, service, staff skills and time window', () => {
  const s = makeScheduler();
  const early = s.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', latest: '12:00', customerName: 'E', customerPhone: '+2' });
  const any = s.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'F', customerPhone: '+3' });
  s.joinWaitlist({ serviceId: 'beard', date: '2027-01-12', customerName: 'G', customerPhone: '+4' });
  const slot = { start: '2027-01-12T15:00', staffId: 'lina', serviceId: 'haircut', minutes: 30 };
  assert.deepEqual(s.waitlistMatches(slot).map((w) => w.id), [any.id]); // Lina does not do beards; E wants mornings
  assert.deepEqual(s.waitlistMatches({ ...slot, start: '2027-01-12T10:00' }).map((w) => w.id), [early.id, any.id]);
});
