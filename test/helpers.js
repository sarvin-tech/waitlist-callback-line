import { readFileSync } from 'node:fs';
import { Scheduler } from '../src/scheduler.js';

export const business = () => JSON.parse(readFileSync(new URL('../data/business.example.json', import.meta.url), 'utf8'));
// Monday 2027-01-11, 10:00 in New York (the example shop's timezone)
export const fixedNow = () => new Date('2027-01-11T15:00:00Z');
export const makeScheduler = (opts = {}) => new Scheduler({ business: business(), now: fixedNow, ...opts });
export const tick = () => new Promise((r) => setImmediate(r));
