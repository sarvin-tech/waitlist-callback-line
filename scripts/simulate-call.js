#!/usr/bin/env node
// Runs the whole service locally and plays the part of Twilio Conversation
// Relay over a real WebSocket, so the call flow can be seen end to end with
// no phone number, no Twilio account and (by default) no LLM key.
//
//   npm run simulate                 scripted demo: cancel -> waitlist callback
//   npm run simulate -- --interactive  type as the caller
import readline from 'node:readline';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { seedDemo } from '../src/seed.js';

const env = { ...process.env, MOCK_TWILIO: '1', SKIP_SIGNATURE_CHECK: '1', PORT: process.env.PORT || '8099' };
env.PUBLIC_URL = `http://localhost:${env.PORT}`;
const config = loadConfig(env);
config.business.outboundCallWindow = ['00:00', '24:00']; // simulation runs at any hour
const app = createApp(config, { log: process.env.DEBUG ? (...a) => console.error('[log]', ...a) : () => {} });
const callerPhone = '+15550000001';
const waitlistPhone = '+15550000002';
seedDemo(app.scheduler, { DEMO_CALLER_PHONE: callerPhone, DEMO_WAITLIST_PHONE: waitlistPhone });
await new Promise((r) => app.server.listen(config.port, r));

function openCall({ from, to, params, label }) {
  const ws = new WebSocket(`ws://localhost:${config.port}/relay`);
  let buffer = '';
  const listeners = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'text') {
      buffer += m.token;
      if (m.last) {
        console.log(`  ${label} agent: ${buffer.trim()}`);
        buffer = '';
        listeners.splice(0).forEach((f) => f());
      }
    } else if (m.type === 'end') {
      console.log(`  ${label} [call handed back to Twilio: ${JSON.parse(m.handoffData).reasonCode}]`);
      listeners.splice(0).forEach((f) => f());
    }
  });
  const ready = new Promise((r) => ws.on('open', r)).then(() => {
    ws.send(JSON.stringify({ type: 'setup', callSid: `CA_sim_${label}`, from, to, direction: 'inbound', customParameters: params }));
    if (params.greeting) console.log(`  ${label} agent: ${params.greeting}`);
  });
  const settle = () => new Promise((r) => setTimeout(r, 150));
  return {
    ready,
    async say(text) {
      console.log(`  ${label} caller: ${text}`);
      const done = new Promise((r) => listeners.push(r));
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true }));
      await Promise.race([done, new Promise((r) => setTimeout(r, 15000))]);
      await settle();
    },
    interrupt(heard) {
      ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: heard, durationUntilInterruptMs: 500 }));
    },
    close: () => ws.close(),
  };
}

const greeting = `Hi, thanks for calling ${config.business.name}. I can book, move or cancel an appointment. How can I help?`;

if (process.argv.includes('--interactive')) {
  const call = openCall({ from: callerPhone, to: '+15559990000', params: { mode: 'inbound', greeting }, label: '' });
  await call.ready;
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) await call.say(line);
} else {
  console.log('\n=== Call 1: a booked customer calls to cancel ===');
  const c1 = openCall({ from: callerPhone, to: '+15559990000', params: { mode: 'inbound', greeting }, label: '[1]' });
  await c1.ready;
  await c1.say('Hi, I need to cancel my haircut tomorrow.');
  await c1.say('Yes please.');
  await c1.say("No, that's all, thanks.");
  c1.close();

  await new Promise((r) => setTimeout(r, 300));
  const outbound = app.clients.calls.created.at(-1);
  if (!outbound) {
    console.log('\n(no waitlist call was placed - outside the outbound call window?)');
  } else {
    const offerId = new URL(outbound.url).searchParams.get('offer');
    const offer = app.dialer.get(offerId);
    console.log(`\n=== Twilio places outbound call to the waitlist: ${outbound.to} ===`);
    const c2 = openCall({
      from: config.twilio.phoneNumber || '+15559990000',
      to: outbound.to,
      params: { mode: 'waitlist-offer', offerId, greeting: `Hi ${offer.customerName}, this is ${config.business.name}. A haircut spot just opened on ${offer.spokenTime}. Would you like it?` },
      label: '[2]',
    });
    await c2.ready;
    await c2.say('Oh great, yes please!');
    c2.close();
  }

  console.log('\n=== Messages sent (mock) ===');
  for (const m of app.clients.messages.sent) console.log(`  to ${m.to} via ${m.channel}: ${m.body}`);
  const rebooked = app.scheduler.appointments.find((a) => a.source === 'waitlist-callback');
  console.log(`\nSlot refilled from waitlist: ${rebooked ? `yes (${rebooked.customerName}, ${rebooked.start})` : 'no'}`);
}

app.server.close();
app.wss.close();
process.exit(0);
