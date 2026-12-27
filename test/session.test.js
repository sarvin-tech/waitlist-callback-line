import test from 'node:test';
import assert from 'node:assert/strict';
import { makeScheduler, fixedNow } from './helpers.js';
import { CallSession } from '../src/session.js';
import { WaitlistDialer } from '../src/waitlistDialer.js';
import { MockCalls, MockMessages } from '../src/twilio/clients.js';
import { createAgentFactory } from '../src/llm/index.js';
import { OpenAICompatibleAgent } from '../src/llm/openaiCompatible.js';

function harness({ agentFactory = createAgentFactory({ provider: 'scripted' }), from = '+15550001122' } = {}) {
  const scheduler = makeScheduler();
  const calls = new MockCalls();
  const messages = new MockMessages();
  const dialer = new WaitlistDialer({ scheduler, calls, publicUrl: 'https://example.test', now: fixedNow });
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), scheduler, dialer, messages, agentFactory });
  const spokenTurns = () => {
    const turns = [];
    let cur = '';
    for (const m of sent) {
      if (m.type !== 'text') continue;
      cur += m.token;
      if (m.last) {
        turns.push(cur.trim());
        cur = '';
      }
    }
    return turns;
  };
  const setup = (params = { mode: 'inbound', greeting: 'Hi, how can I help?' }, to = '+15559990000') =>
    session.handle({ type: 'setup', callSid: 'CA1', from, to, customParameters: params });
  const say = (t) => session.handle({ type: 'prompt', voicePrompt: t, last: true });
  return { scheduler, calls, messages, dialer, session, sent, spokenTurns, setup, say };
}

test('books an appointment over a full spoken conversation', async () => {
  const h = harness();
  await h.setup();
  await h.say('Hi, can I get a haircut tomorrow afternoon?');
  assert.match(h.spokenTurns().at(-1), /^I have 12 PM, 12:30 PM, 1 PM on Tuesday, January 12/);
  await h.say('The second one please.');
  assert.match(h.spokenTurns().at(-1), /what name/i);
  await h.say("It's Deniz.");
  assert.match(h.spokenTurns().at(-1), /Tuesday, January 12 at 12:30 PM with Emre\. Shall I lock it in/);
  await h.say('Yes.');
  assert.match(h.spokenTurns().at(-1), /You are booked .* confirmation/);
  const appt = h.scheduler.activeAppointments()[0];
  assert.equal(appt.customerName, 'Deniz');
  assert.equal(appt.customerPhone, '+15550001122');
  assert.equal(h.messages.sent.length, 1);
  await h.say("No that's all.");
  assert.equal(h.sent.at(-1).type, 'end');
  assert.equal(JSON.parse(h.sent.at(-1).handoffData).reasonCode, 'done');
});

test('a full day leads to the waitlist', async () => {
  const h = harness();
  for (const staffId of ['emre', 'lina'])
    for (let hr = 9; hr < 19; hr++) for (const mm of ['00', '30'])
      h.scheduler.book({ serviceId: 'haircut', start: `2027-01-12T${String(hr).padStart(2, '0')}:${mm}`, staffId, customerName: 'X' });
  await h.setup();
  await h.say('Haircut tomorrow please, my name is Deniz.');
  assert.match(h.spokenTurns().at(-1), /fully booked.*waitlist/);
  await h.say('Yes, please.');
  assert.match(h.spokenTurns().at(-1), /on the waitlist/);
  assert.equal(h.scheduler.waitlist[0].customerName, 'Deniz');
  assert.equal(h.scheduler.waitlist[0].customerPhone, '+15550001122');
});

test('callers can only cancel their own appointments', async () => {
  const h = harness({ from: '+19998887777' });
  h.scheduler.book({ serviceId: 'haircut', start: '2027-01-12T15:00', customerName: 'Other', customerPhone: '+1000' });
  await h.setup();
  await h.say('I want to cancel my appointment');
  assert.match(h.spokenTurns().at(-1), /could not find an upcoming booking/);
  assert.equal(h.scheduler.activeAppointments().length, 1);
});

test('interrupting trims what the agent "said" to what the caller heard', async () => {
  const h = harness();
  await h.setup();
  await h.say('haircut tomorrow afternoon');
  await h.session.handle({ type: 'interrupt', utteranceUntilInterrupt: 'I have 12 PM,', durationUntilInterruptMs: 400 });
  const lastAssistant = h.session.history.filter((m) => m.role === 'assistant' && m.content).at(-1);
  assert.equal(lastAssistant.content, 'I have 12 PM, [interrupted by caller]');
  await h.say('12 PM is perfect, my name is Deniz');
  assert.match(h.spokenTurns().at(-1), /12 PM with Emre\. Shall I lock it in/);
});

test('asking for a person hands the call back with a live-agent handoff', async () => {
  const h = harness();
  await h.setup();
  await h.say('Can I talk to a real person?');
  const end = h.sent.at(-1);
  assert.equal(end.type, 'end');
  assert.equal(JSON.parse(end.handoffData).reasonCode, 'live-agent-handoff');
});

test('outbound waitlist call accepts with keypad 1', async () => {
  const h = harness({ from: '+15559990000' });
  const a = h.scheduler.book({ serviceId: 'haircut', start: '2027-01-12T15:00', staffId: 'emre', customerName: 'A', customerPhone: '+100' });
  h.scheduler.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Sam', customerPhone: '+200' });
  h.scheduler.cancel(a.id);
  await new Promise((r) => setImmediate(r));
  const offer = [...h.dialer.offers.values()][0];
  await h.setup({ mode: 'waitlist-offer', offerId: offer.id, greeting: 'Hi Sam...' }, '+200');
  await h.session.handle({ type: 'dtmf', digit: '1' });
  const booked = h.scheduler.activeAppointments().find((x) => x.customerName === 'Sam');
  assert.equal(booked.start, '2027-01-12T15:00');
  assert.equal(booked.customerPhone, '+200');
  assert.equal(h.sent.at(-1).type, 'end');
});

// A fake streaming chat-completions endpoint: first reply streams words and a
// tool call in pieces, second reply reads the tool result back.
function fakeLlmFetch(captured) {
  const sse = (events) =>
    new Response(new ReadableStream({
      start(c) {
        for (const e of events) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
        c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        c.close();
      },
    }), { status: 200 });
  let n = 0;
  return async (url, init) => {
    captured.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    n += 1;
    if (n === 1) {
      return sse([
        { choices: [{ delta: { content: 'Let me ' } }] },
        { choices: [{ delta: { content: 'check.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'find_open_slots', arguments: '{"service_id":"beard",' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"date":"2027-01-12"}' } }] } }] },
      ]);
    }
    return sse([{ choices: [{ delta: { content: 'I have 9 AM free.' } }] }]);
  };
}

test('streams tokens and runs tool calls from an OpenAI-style endpoint', async () => {
  const captured = [];
  const agent = new OpenAICompatibleAgent({ apiKey: 'test-key', baseUrl: 'https://llm.example/v1', model: 'm', fetchImpl: fakeLlmFetch(captured) });
  const h = harness({ agentFactory: () => agent });
  await h.setup();
  await h.say('Beard trim tomorrow?');
  assert.deepEqual(h.spokenTurns(), ['Let me check.', 'I have 9 AM free.']);
  assert.equal(captured[0].url, 'https://llm.example/v1/chat/completions');
  assert.equal(captured[0].auth, 'Bearer test-key');
  assert.equal(captured[0].body.tools[0].type, 'function');
  const toolMsg = captured[1].body.messages.find((m) => m.role === 'tool');
  assert.equal(JSON.parse(toolMsg.content).slots[0].start, '2027-01-12T09:00');
  assert.equal(captured[1].body.messages.find((m) => m.tool_calls).tool_calls[0].function.name, 'find_open_slots');
});

test('a failing model gets a spoken apology, not dead air', async () => {
  const agent = { complete: async () => { throw new Error('boom'); } };
  const h = harness({ agentFactory: () => agent });
  await h.setup();
  await h.say('hello');
  assert.match(h.spokenTurns().at(-1), /problem on my side/);
});

// Manual timers so silence handling can be tested without waiting.
function fakeTimers() {
  const pending = new Set();
  return {
    pending,
    setTimeout: (fn, ms) => { const t = { fn, ms }; pending.add(t); return t; },
    clearTimeout: (t) => pending.delete(t),
    fire() { const [t] = pending; pending.delete(t); t.fn(); },
  };
}

test('a silent caller is nudged once, then the call ends politely', async () => {
  const timers = fakeTimers();
  const scheduler = makeScheduler();
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), scheduler, dialer: null, messages: new MockMessages(), agentFactory: createAgentFactory({ provider: 'scripted' }), silenceMs: 5000, timers });
  await session.handle({ type: 'setup', callSid: 'CA1', from: '+1555', to: '+1999', customParameters: { mode: 'inbound', greeting: 'Hi, how can I help?' } });
  assert.equal(timers.pending.size, 1);
  assert.ok([...timers.pending][0].ms > 5000, 'clock starts after the greeting has been spoken');
  timers.fire();
  assert.match(sent.at(-1).token, /Are you still there/);
  assert.equal(sent.at(-1).last, true);
  timers.fire();
  assert.match(sent.at(-2).token, /Goodbye/);
  assert.equal(sent.at(-1).type, 'end');
  assert.equal(timers.pending.size, 0);
});

test('speaking resets the silence clock', async () => {
  const timers = fakeTimers();
  const scheduler = makeScheduler();
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), scheduler, dialer: null, messages: new MockMessages(), agentFactory: createAgentFactory({ provider: 'scripted' }), silenceMs: 5000, timers });
  await session.handle({ type: 'setup', callSid: 'CA1', from: '+1555', to: '+1999', customParameters: { mode: 'inbound', greeting: 'Hi' } });
  timers.fire(); // nudge
  await session.handle({ type: 'prompt', voicePrompt: 'haircut tomorrow afternoon', last: true });
  assert.equal(session.silenceCount, 0);
  assert.equal(timers.pending.size, 1, 'one fresh timer after the reply');
  session.close();
  assert.equal(timers.pending.size, 0, 'hang-up clears the timer');
});

test('barge-in during a tool call keeps tool results next to their request', async () => {
  // Model asks for a tool; while the tool runs, the caller speaks again.
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const agent = {
    async complete() {
      n += 1;
      if (n === 1) return { content: '', toolCalls: [{ id: 't1', name: 'find_open_slots', arguments: { service_id: 'haircut', date: '2027-01-12' } }] };
      return { content: 'Okay.', toolCalls: [] };
    },
  };
  const h = harness({ agentFactory: () => agent });
  await h.setup();
  const first = h.say('haircut tomorrow');
  // Slow the tool down so the second prompt lands while it runs.
  const runner = h.session.runner;
  const orig = runner.run.bind(runner);
  runner.run = async (...a) => { await gate; return orig(...a); };
  await new Promise((r) => setImmediate(r));
  const second = h.say('actually make it Wednesday');
  release();
  await Promise.all([first, second]);
  const roles = h.session.history.map((m) => m.role);
  const callIdx = h.session.history.findIndex((m) => m.tool_calls);
  assert.equal(roles[callIdx + 1], 'tool', 'tool result follows the tool call');
  assert.equal(h.session.history[callIdx + 2].content, 'actually make it Wednesday');
});

test('interrupting a reply that is still streaming keeps only what was heard', async () => {
  let release;
  const agent = {
    complete({ onToken, signal }) {
      onToken('I have 12 PM, ');
      onToken('12:30 PM and 1 PM.');
      return new Promise((resolve, reject) => {
        release = () => resolve({ content: 'I have 12 PM, 12:30 PM and 1 PM.', toolCalls: [] });
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
  };
  const h = harness({ agentFactory: () => agent });
  await h.setup();
  h.session.history.push({ role: 'assistant', content: 'An older reply' });
  const turn = h.say('haircut tomorrow');
  await new Promise((r) => setImmediate(r));
  await h.session.handle({ type: 'interrupt', utteranceUntilInterrupt: 'I have 12 PM,' });
  await turn;
  const assistants = h.session.history.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.ok(assistants.includes('An older reply'), 'older replies are left alone');
  assert.equal(assistants.at(-1), 'I have 12 PM, [interrupted by caller]');
  void release;
});

test('a caller named by the TwiML wins over "from"', async () => {
  const h = harness({ from: '+15550009999' });
  await h.setup({ mode: 'inbound', greeting: 'Hi', caller: '+15551230000' });
  assert.equal(h.session.callerPhone, '+15551230000');
});
