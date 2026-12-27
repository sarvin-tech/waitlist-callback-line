import { addDays, weekdayOf } from './time.js';

// Fills tomorrow (or the next open day) so the demo shows a busy shop:
// one booking owned by DEMO_CALLER_PHONE (the phone you call from in the
// video, so you can cancel it) and one waitlist entry for DEMO_WAITLIST_PHONE
// (a second phone that gets the automatic callback).
export function seedDemo(scheduler, env = {}) {
  const b = scheduler.business;
  let day = addDays(scheduler.today().date, 1);
  while (!b.hours[weekdayOf(day)]) day = addDays(day, 1);
  const [open, close] = b.hours[weekdayOf(day)];
  const fillers = ['Jordan', 'Maya', 'Chris', 'Priya', 'Leo', 'Nina', 'Omar', 'Grace', 'Ben', 'Ivy', 'Marco', 'Tess'];
  let n = 0;
  for (const staff of b.staff) {
    for (let m = toMin(open); m + 30 <= toMin(close); m += 30) {
      const start = `${day}T${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
      const isCallerSlot = staff.id === b.staff[0].id && m === toMin(open) + 6 * 60;
      scheduler.book({
        serviceId: 'haircut',
        start,
        staffId: staff.id,
        customerName: isCallerSlot ? env.DEMO_CALLER_NAME || 'Alex' : fillers[n++ % fillers.length],
        customerPhone: isCallerSlot ? env.DEMO_CALLER_PHONE || '+15550000001' : `+1555000${String(1000 + n).slice(-4)}`,
        source: 'seed',
      });
    }
  }
  scheduler.joinWaitlist({
    serviceId: 'haircut',
    date: day,
    customerName: env.DEMO_WAITLIST_NAME || 'Sam',
    customerPhone: env.DEMO_WAITLIST_PHONE || '+15550000002',
  });
  return { day };
}

const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const pad = (n) => String(n).padStart(2, '0');
