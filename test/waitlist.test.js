import test from 'node:test';
import assert from 'node:assert/strict';
import { makeScheduler, fixedNow, tick } from './helpers.js';
import { WaitlistDialer } from '../src/waitlistDialer.js';
import { MockCalls } from '../src/twilio/clients.js';

function setup(now = fixedNow) {
  const scheduler = makeScheduler();
  const calls = new MockCalls();
  const dialer = new WaitlistDialer({ scheduler, calls, publicUrl: 'https://example.test', now });
  const appt = scheduler.book({ serviceId: 'haircut', start: '2027-01-12T15:00', staffId: 'emre', customerName: 'A', customerPhone: '+100' });
  const w1 = scheduler.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Sam', customerPhone: '+200' });
  const w2 = scheduler.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Kim', customerPhone: '+300' });
  return { scheduler, calls, dialer, appt, w1, w2 };
}

test('a cancellation calls the first person on the waitlist', async () => {
  const { scheduler, calls, appt } = setup();
  scheduler.cancel(appt.id);
  await tick();
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].to, '+200');
  assert.match(calls.created[0].url, /^https:\/\/example\.test\/voice\/outbound\?offer=/);
  assert.match(calls.created[0].statusCallback, /\/voice\/status\?offer=/);
});

test('saying yes books the freed slot for the waitlisted person', async () => {
  const { scheduler, dialer, appt, w1 } = setup();
  scheduler.cancel(appt.id);
  await tick();
  const offer = [...dialer.offers.values()][0];
  const booked = dialer.accept(offer.id);
  assert.equal(booked.customerName, 'Sam');
  assert.equal(booked.start, '2027-01-12T15:00');
  assert.equal(scheduler.waitlist.find((w) => w.id === w1.id).status, 'booked');
  assert.throws(() => dialer.accept(offer.id));
});

test('a no, or an unanswered call, moves on to the next person', async () => {
  const { scheduler, calls, dialer, appt } = setup();
  scheduler.cancel(appt.id);
  await tick();
  const first = [...dialer.offers.values()][0];
  await dialer.decline(first.id);
  assert.equal(calls.created.at(-1).to, '+300');
  const second = [...dialer.offers.values()][1];
  await dialer.callEnded(second.id, 'no-answer');
  assert.equal(calls.created.length, 2); // nobody left who has not been asked
});

test('no calls outside the outbound call window', async () => {
  const late = () => new Date('2027-01-12T03:30:00Z'); // 22:30 in New York
  const { scheduler, calls, appt } = setup(late);
  scheduler.cancel(appt.id);
  await tick();
  assert.equal(calls.created.length, 0);
});

test('no call if someone else already re-booked the slot', async () => {
  const { scheduler, calls, dialer } = setup();
  const res = await dialer.offerSlot({ start: '2027-01-12T15:00', staffId: 'emre', serviceId: 'haircut', minutes: 30 });
  assert.equal(res, null);
  assert.equal(calls.created.length, 0);
});
