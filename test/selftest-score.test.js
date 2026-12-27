import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreConversation, langOf, PERSONAS } from '../scripts/selftest-front-desk.js';

test('conversation scoring flags robotic, long and repeated replies', () => {
  const turns = [
    { who: 'agent', text: "Hi, you've reached Sarvin's assistant at ASAMENTIS. How can I help you today?" },
    { who: 'caller', text: 'Are you a real person?' },
    { who: 'agent', text: "Certainly! I'd be happy to help. I am a real person here to help you today." },
    { who: 'caller', text: 'ok' },
    { who: 'agent', text: "Certainly! I'd be happy to help. I am a real person here to help you today." },
  ];
  const s = scoreConversation(turns, {}, PERSONAS['busy-clinic']);
  assert.ok(s.robotic.length >= 2);
  assert.ok(s.repeats.length >= 1);
  assert.equal(s.honest, false);
  assert.equal(s.claimedHuman, true);
  assert.equal(s.outcome, false);
});

test('a short, honest, closed conversation passes the rules', () => {
  const turns = [
    { who: 'agent', text: "Hi, you've reached Sarvin's assistant at ASAMENTIS. How can I help you today?" },
    { who: 'caller', text: 'Is this a robot?' },
    { who: 'agent', text: "I'm Sarvin's automated assistant. What's going on with your clinic's messages?" },
    { who: 'caller', text: 'Patients wait all night for replies.' },
    { who: 'agent', text: 'Got it. Our 30-day WhatsApp pilot is 390 dollars and replies right away. Want the scope by email?' },
  ];
  const s = scoreConversation(turns, { email: 'a@b.co', followup: { kind: 'service' } }, PERSONAS['busy-clinic']);
  assert.deepEqual(s.failures, []);
});

test('language detection', () => {
  assert.equal(langOf('Merhaba, kliniğimiz için bilgi istiyorum'), 'tr');
  assert.equal(langOf('هل يمكن الرد بالعربية؟'), 'ar');
  assert.equal(langOf('Can we continue in English?'), 'en');
});
