import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTime, parseDateTime, parseService, extractName } from '../src/llm/scriptedAgent.js';

const today = { date: '2027-01-11', time: '10:00', weekday: 'mon' };
test('offline agent parsing', () => {
  assert.equal(parseTime('at 3'), '15:00');
  assert.equal(parseTime('10:30 am'), '10:30');
  assert.equal(parseTime('12 pm'), '12:00');
  assert.equal(parseTime('I have 2 kids'), null);
  assert.deepEqual(parseDateTime('friday afternoon', today), { date: '2027-01-15', after: '12:00' });
  assert.deepEqual(parseDateTime('next monday at 4pm', today), { date: '2027-01-18', after: '16:00' });
  assert.equal(parseService('haircut and beard'), 'haircut-beard');
  assert.equal(parseService('my son needs a cut'), 'kids-cut');
  assert.equal(extractName("Hi, it's Deniz"), 'Deniz');
});
