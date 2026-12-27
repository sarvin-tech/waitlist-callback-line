import test from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { fixedNow, makeScheduler } from './helpers.js';
import { MockCalls, MockMessages } from '../src/twilio/clients.js';

const TOKEN = 'test_auth_token_not_real';

async function start(extraEnv = {}) {
  const env = { PORT: '0', PUBLIC_URL: 'https://line.example', TWILIO_AUTH_TOKEN: TOKEN, TWILIO_ACCOUNT_SID: 'ACtest', DEMO_TOKEN: 'demo', ...extraEnv };
  const config = loadConfig(env);
  const clients = { calls: new MockCalls(), messages: new MockMessages(), mock: true };
  const app = createApp(config, { log: () => {}, now: fixedNow, scheduler: makeScheduler(), clients });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const stop = () => new Promise((r) => { app.wss.close(); app.server.close(r); });
  return { app, base, stop, config };
}

const signed = (path, params) => ({
  'content-type': 'application/x-www-form-urlencoded',
  'x-twilio-signature': twilio.getExpectedTwilioSignature(TOKEN, `https://line.example${path}`, params),
});

test('incoming call TwiML connects Conversation Relay to our WebSocket', async () => {
  const { base, stop } = await start();
  const params = { CallSid: 'CA1', From: '+15550001122' };
  const res = await fetch(`${base}/voice/incoming`, { method: 'POST', headers: signed('/voice/incoming', params), body: new URLSearchParams(params) });
  const xml = await res.text();
  assert.equal(res.status, 200);
  assert.match(xml, /<Connect action="https:\/\/line\.example\/voice\/after"><ConversationRelay url="wss:\/\/line\.example\/relay"/);
  assert.match(xml, /interruptible="any"/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /welcomeGreeting="Hi, thanks for calling Northside Barbers/);
  assert.match(xml, /hints="Northside Barbers,Emre,Lina,Haircut/);
  await stop();
});

test('requests without a valid Twilio signature are rejected', async () => {
  const { base, stop } = await start();
  const res = await fetch(`${base}/voice/incoming`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'forged' }, body: 'From=%2B1' });
  assert.equal(res.status, 403);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/relay`);
  const err = await new Promise((r) => ws.on('error', r));
  assert.match(String(err.message), /403/);
  await stop();
});

test('live-agent handoff dials the shop when a number is set', async () => {
  const { base, stop } = await start({ HANDOFF_PHONE_NUMBER: '+15551112233' });
  const params = { HandoffData: JSON.stringify({ reasonCode: 'live-agent-handoff' }) };
  const res = await fetch(`${base}/voice/after`, { method: 'POST', headers: signed('/voice/after', params), body: new URLSearchParams(params) });
  assert.match(await res.text(), /<Dial>\+15551112233<\/Dial>/);
  await stop();
});

test('demo trigger needs the token, a valid number, and is rate limited', async () => {
  const { app, base, stop } = await start();
  const post = (body) => fetch(`${base}/demo/call-me`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ token: 'nope', to: '+15551234567' })).status, 403);
  assert.equal((await post({ token: 'demo', to: '555' })).status, 400);
  assert.equal((await post({ token: 'demo', to: '+15551234567' })).status, 200);
  assert.equal((await post({ token: 'demo', to: '+15551234567' })).status, 429);
  assert.equal(app.clients.calls.created[0].url, 'https://line.example/voice/incoming');
  await stop();
});

test('end to end over a real WebSocket: cancel, waitlist call, status callback', async () => {
  const { app, base, stop } = await start({ SKIP_SIGNATURE_CHECK: '1' });
  const s = app.scheduler;
  s.book({ serviceId: 'haircut', start: '2027-01-12T15:00', staffId: 'emre', customerName: 'Alex', customerPhone: '+111' });
  s.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Sam', customerPhone: '+222' });
  s.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Kim', customerPhone: '+333' });

  const ws = new WebSocket(`${base.replace('http', 'ws')}/relay`);
  await new Promise((r) => ws.on('open', r));
  const received = [];
  ws.on('message', (d) => received.push(JSON.parse(d.toString())));
  const waitFor = async (pred) => { for (let i = 0; i < 100 && !received.some(pred); i++) await new Promise((r) => setTimeout(r, 20)); };
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA9', from: '+111', to: '+1999', customParameters: { mode: 'inbound' } }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'cancel my appointment please', last: true }));
  await waitFor((m) => m.type === 'text' && /cancel it\?/.test(m.token));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'yes', last: true }));
  await waitFor((m) => m.type === 'text' && /That is cancelled/.test(m.token));
  ws.close();
  assert.equal(app.clients.calls.created[0].to, '+222');

  // Sam does not answer -> Twilio status callback -> Kim gets the call.
  const offerId = new URL(app.clients.calls.created[0].statusCallback).searchParams.get('offer');
  await fetch(`${base}/voice/status?offer=${offerId}`, { method: 'POST', body: new URLSearchParams({ CallStatus: 'no-answer' }) });
  assert.equal(app.clients.calls.created[1].to, '+333');

  // Kim's call: answering machine gets a short message instead of the agent.
  const kimOffer = new URL(app.clients.calls.created[1].url).searchParams.get('offer');
  const vm = await fetch(`${base}/voice/outbound?offer=${kimOffer}`, { method: 'POST', body: new URLSearchParams({ AnsweredBy: 'machine_end_beep' }) });
  assert.match(await vm.text(), /<Say>.*missed you/);
  const live = await fetch(`${base}/voice/outbound?offer=${kimOffer}`, { method: 'POST', body: new URLSearchParams({ AnsweredBy: 'human' }) });
  const xml = await live.text();
  assert.match(xml, /<Parameter name="mode" value="waitlist-offer"\/>/);
  assert.match(xml, /Hi Kim, this is Northside Barbers/);
  const state = await (await fetch(`${base}/demo/state?token=demo`)).json();
  assert.equal(state.appointments[0].phone, '+11•••11');
  await stop();
});

test('a judge-triggered call treats the judge (To) as the caller', async () => {
  const { base, stop } = await start();
  const params = { CallSid: 'CA2', Direction: 'outbound-api', From: '+15550009999', To: '+15551230000' };
  const xml = await (await fetch(`${base}/voice/incoming`, { method: 'POST', headers: signed('/voice/incoming', params), body: new URLSearchParams(params) })).text();
  assert.match(xml, /<Parameter name="caller" value="\+15551230000"\/>/);
  const inbound = { CallSid: 'CA3', Direction: 'inbound', From: '+15557770000', To: '+15550009999' };
  const xml2 = await (await fetch(`${base}/voice/incoming`, { method: 'POST', headers: signed('/voice/incoming', inbound), body: new URLSearchParams(inbound) })).text();
  assert.match(xml2, /<Parameter name="caller" value="\+15557770000"\/>/);
  await stop();
});

test('waitlist demo: the judge gets the offer, even after hours, and a no is not passed on', async () => {
  const { app, base, stop } = await start();
  // Someone else already waits for that day; the demo must not call them.
  app.scheduler.joinWaitlist({ serviceId: 'haircut', date: '2027-01-12', customerName: 'Other', customerPhone: '+15550004444' });
  app.scheduler.business.outboundCallWindow = ['00:00', '00:01'];
  const res = await fetch(`${base}/demo/waitlist-call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'demo', to: '+15551234567', name: 'Sam<script>' }) });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.calling, '+15551234567');
  assert.match(out.slot, /Tuesday, January 12 at 9 AM/);
  assert.equal(app.clients.calls.created.length, 1);
  assert.equal(app.clients.calls.created[0].to, '+15551234567');
  const offer = app.dialer.get(out.offer);
  assert.equal(offer.customerName, 'Samscript');
  await app.dialer.decline(offer.id);
  await fetch(`${base}/voice/status?offer=${offer.id}`, { method: 'POST', headers: signed(`/voice/status?offer=${offer.id}`, { CallStatus: 'completed' }), body: new URLSearchParams({ CallStatus: 'completed' }) });
  assert.equal(app.clients.calls.created.length, 1, 'nobody else is called');
  assert.equal(app.scheduler.appointments.find((a) => a.source === 'demo').status, 'cancelled');
  await stop();
});

test('demo calls have a daily cap across all numbers', async () => {
  const { base, stop } = await start({ DEMO_DAILY_CALL_CAP: '2' });
  const post = (to) => fetch(`${base}/demo/call-me`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'demo', to }) });
  assert.equal((await post('+15551110001')).status, 200);
  assert.equal((await post('+15551110002')).status, 200);
  const third = await post('+15551110003');
  assert.equal(third.status, 429);
  assert.match(await third.text(), /daily/);
  await stop();
});

test('demo page is served and escapes the token', async () => {
  const { base, stop } = await start();
  const html = await (await fetch(`${base}/demo?token=%22%3E%3Cb%3E`)).text();
  assert.match(html, /Call me: waitlist offer/);
  assert.ok(!html.includes('"><b>'));
  await stop();
});
