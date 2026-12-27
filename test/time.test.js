import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, weekdayOf, spoken, localNow } from '../src/time.js';

test('calendar helpers', () => {
  assert.equal(addDays('2027-01-31', 1), '2027-02-01');
  assert.equal(weekdayOf('2027-01-11'), 'mon');
  assert.equal(spoken('2027-01-12T15:00'), 'Tuesday, January 12 at 3 PM');
  assert.equal(spoken('2027-01-12T09:30'), 'Tuesday, January 12 at 9:30 AM');
  assert.deepEqual(localNow('Europe/Istanbul', new Date('2027-01-11T07:00:00Z')), { date: '2027-01-11', time: '10:00', weekday: 'mon' });
});
