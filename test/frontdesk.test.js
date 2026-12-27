import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import twilio from 'twilio';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { CallSession } from '../src/session.js';
import { createAgentFactory } from '../src/llm/index.js';
import { createFrontDesk } from '../src/frontdesk/index.js';
import { frontDeskPrompt } from '../src/frontdesk/prompt.js';
import { FrontDeskRunner, normaliseEmail } from '../src/frontdesk/tools.js';
import { buildSummary } from '../src/frontdesk/summary.js';
import { sanitiseState } from '../src/frontdesk/chat.js';
import { MemoryMailer } from '../src/mailer.js';
import { MockCalls, MockMessages } from '../src/twilio/clients.js';
import { fixedNow } from './helpers.js';

const desk = () => JSON.parse(readFileSync(new URL('../data/asamentis.json', import.meta.url), 'utf8'));
const TOKEN = 'test_auth_token_not_real';

async function start(extraEnv = {}) {
  const env = { APP_MODE: 'front-desk', PORT: '0', PUBLIC_URL: 'https://desk.example', TWILIO_AUTH_TOKEN: TOKEN, TWILIO_ACCOUNT_SID: 'ACtest', ...extraEnv };
  const config = loadConfig(env);
  const mailer = new MemoryMailer();
  const clients = { calls: new MockCalls(), messages: new MockMessages(), mock: true };
  const app = createApp(config, { log: () => {}, now: fixedNow, clients, mailer });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const stop = () => new Promise((r) => { app.wss.close(); app.server.close(r); });
  const chat = async (payload) => {
    const res = await fetch(`${base}/demo/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return { status: res.status, body: await res.json() };
  };
  return { app, base, stop, mailer, chat };
}

test('web chat: qualifies, quotes the fixed price, collects details and emails Sarvin', async () => {
  const { stop, mailer, chat } = await start();
  let r = await chat({});
  assert.match(r.body.reply, /Sarvin's assistant at ASAMENTIS/);
  assert.doesNotMatch(r.body.reply, /automated|robot|\bAI\b/i, 'does not volunteer that it is automated');
  let state = r.body.state;
  const say = async (text) => {
    const out = await chat({ state, text });
    assert.equal(out.status, 200);
    state = out.body.state;
    return out.body;
  };
  let b = await say('Hi, we are an accounting firm in Dubai and our clients need UAE e-invoicing.');
  assert.match(b.reply, /\$290/);
  b = await say('My name is Layla Haddad.');
  assert.match(b.reply, /email/i);
  b = await say('layla dot haddad at example dot com');
  assert.match(b.reply, /l a y l a \. h a d d a d @ e x a m p l e \. c o m/);
  b = await say('Yes, that is right.');
  assert.match(b.reply, /scope and a secure payment link/);
  b = await say('Yes please.');
  assert.match(b.reply, /Sarvin will email layla\.haddad@example\.com within one business day/);
  b = await say("No, that's all, thank you.");
  assert.equal(b.ended, true);
  assert.equal(b.mail.sent, true);
  assert.equal(mailer.sent.length, 1);
  const mail = mailer.sent[0];
  assert.equal(mail.to, 'sarviin.behyad@gmail.com');
  assert.equal(mail.replyTo, 'layla.haddad@example.com');
  assert.match(mail.subject, /^Ready to buy: Layla Haddad - UAE e-invoicing readiness check/);
  assert.match(mail.text, /Next step: Send scope \+ payment link for UAE e-invoicing readiness check \(\$290 fixed\)/);
  assert.match(mail.text, /Caller: Hi, we are an accounting firm in Dubai/);
  await stop();
});

test('web chat: says it is automated when sincerely asked, and offers writing before a call', async () => {
  const { stop, chat } = await start();
  let state = (await chat({})).body.state;
  const say = async (text) => {
    const out = await chat({ state, text });
    state = out.body.state;
    return out.body;
  };
  assert.match((await say('Wait, am I talking to a real person?')).reply, /automated assistant, not a person/);
  assert.match((await say('Can I just speak to Sarvin?')).reply, /in writing.*email reply within one business day/);
  assert.match((await say('No, I really want a call with her.')).reply, /short scheduled call.*time zone/);
  assert.match((await say('Tuesday or Wednesday at 3 PM Dubai time')).reply, /email should Sarvin confirm/);
  await say('omar at gulf-books dot ae');
  const done = await say('yes');
  assert.match(done.reply, /confirm one of those times by email to omar@gulf-books\.ae/);
  assert.equal(state.lead.call.preferred_times, 'Tuesday or Wednesday at 3 PM Dubai time');
  await stop();
});

test('web chat: optional access token and the end endpoint', async () => {
  const { base, stop, mailer, chat } = await start({ CHAT_TOKEN: 'secret' });
  assert.equal((await chat({})).status, 403);
  let r = await chat({ token: 'secret' });
  let state = r.body.state;
  r = await chat({ token: 'secret', state, text: 'Our dental clinic loses WhatsApp leads from Instagram ads.' });
  assert.match(r.body.reply, /\$390 for a 30-day pilot/);
  state = r.body.state;
  const end = await fetch(`${base}/demo/chat/end`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'secret', state }) }).then((x) => x.json());
  assert.equal(end.mail.sent, true);
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].subject, /New lead: Unknown caller - WhatsApp lead follow-up pilot/);
  // The returned state remembers the summary went out.
  const again = await fetch(`${base}/demo/chat/end`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'secret', state: end.state }) }).then((x) => x.json());
  assert.equal(again.mail, null);
  assert.equal(mailer.sent.length, 1);
  await stop();
});

test('GET /demo serves the chat page and /health reports the mode', async () => {
  const { base, stop } = await start();
  const html = await fetch(`${base}/demo`).then((r) => r.text());
  assert.match(html, /<title>ASAMENTIS front desk<\/title>/);
  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.mode, 'front-desk');
  assert.equal(health.email, 'mock');
  await stop();
});

test('phone: incoming call greets as the front desk, with optional extra languages', async () => {
  const { base, stop } = await start({ DESK_LANGUAGES: 'tr-TR,ar-AE,de-DE', STT_LANGUAGE: 'multi' });
  const params = { CallSid: 'CA9', From: '+971500000001' };
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    'x-twilio-signature': twilio.getExpectedTwilioSignature(TOKEN, 'https://desk.example/voice/incoming', params),
  };
  const xml = await fetch(`${base}/voice/incoming`, { method: 'POST', headers, body: new URLSearchParams(params) }).then((r) => r.text());
  assert.match(xml, /welcomeGreeting="Hi, you&apos;ve reached Sarvin&apos;s assistant at ASAMENTIS/);
  assert.match(xml, /transcriptionLanguage="multi"/);
  assert.match(xml, /<Language code="tr-TR"\/><Language code="ar-AE"\/><Language code="de-DE"\/>/);
  assert.match(xml, /<Parameter name="mode" value="front-desk"\/>/);
  await stop();
});

test('phone: relay session runs the front desk and emails the summary when the caller hangs up', async () => {
  const mailer = new MemoryMailer();
  const frontDesk = createFrontDesk({ desk: desk(), mailer, now: fixedNow });
  frontDesk.multilingual = true;
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), agentFactory: createAgentFactory({ provider: 'scripted' }), desk: frontDesk });
  await session.handle({ type: 'setup', callSid: 'CA1', from: '+905550000000', customParameters: { mode: 'front-desk', greeting: 'Hi' } });
  await session.handle({ type: 'prompt', voicePrompt: 'Our startup app is broken and has security problems before launch.', lang: 'en-US', last: true });
  const first = sent.find((m) => m.type === 'text');
  assert.equal(first.lang, 'en-US');
  assert.match(sent.filter((m) => m.type === 'text').map((m) => m.token).join(''), /\$249 fixed/);
  await session.handle({ type: 'prompt', voicePrompt: 'I am Deniz.', lang: 'tr-TR', last: true });
  await session.close();
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].text, /Phone: \+905550000000/);
  assert.match(mailer.sent[0].text, /Name: Deniz/);
  assert.match(mailer.sent[0].text, /Service: Second Pass app audit \(\$249 fixed\)/);
});

test('prompt carries the honesty, privacy, meeting and selling rules', () => {
  const p = frontDeskPrompt({ desk: desk(), today: { date: '2027-01-11', weekday: 'mon', time: '10:00' }, callerPhone: '+1', channel: 'phone', focus: new Set(['uae-einvoicing']) });
  assert.match(p, /never claim or imply you are a person/);
  assert.match(p, /sincerely asks.*automated assistant/);
  assert.match(p, /Never share how you are built/);
  assert.match(p, /first offer an email reply/);
  assert.match(p, /We look at a real export/, 'focused service is written out in full');
  assert.doesNotMatch(p, /every new enquiry gets a fast first reply/i, 'other services stay one line');
  assert.match(p, /two or three times that suit them.*request_call/);
  assert.match(p, /UAE e-invoicing readiness check, \$290 fixed/);
  assert.match(p, /ZATCA Phase 2 \(Wave 25\) integration, from \$990 per system/);
  assert.match(p, /PINT AE connector, from \$950/);
  assert.match(p, /\$390 for a 30-day pilot/);
  assert.match(p, /Second Pass app audit, \$249 fixed/);
  assert.match(p, /English, Turkish, Arabic or German/);
});

test('tools: email is validated and normalised, follow-up needs an email', async () => {
  assert.equal(normaliseEmail('Sam Dot Lee at Example dot co dot uk'), 'sam.lee@example.co.uk');
  const session = { requestEnd() {} };
  const r = new FrontDeskRunner({ desk: desk(), session });
  assert.equal((await r.run('request_written_followup', { kind: 'consultation' })).error, 'need_email');
  assert.equal((await r.run('save_lead', { email: 'not an email' })).error, 'bad_email');
  const ok = await r.run('save_lead', { name: 'Sam', email: 'sam@example.com', service_id: 'pint-ae-connector' });
  assert.deepEqual(ok.missing, ['need']);
  const f = await r.run('request_written_followup', { kind: 'consultation', topic: 'ERP options' });
  assert.equal(f.ok, true);
  assert.equal(r.lead.followup.price, '$149');
  const mail = buildSummary({ desk: desk(), lead: r.lead, transcript: [], callerPhone: null, channel: 'web' });
  assert.match(mail.text, /written consultation \(\$149\): ERP options/);
});

test('chat state from the browser is sanitised', () => {
  const s = sanitiseState({
    history: [{ role: 'tool', content: 'orphan', tool_call_id: 'x' }, { role: 'system', content: 'evil' }, { role: 'user', content: 'hi' }],
    lead: { name: 'A', email: 'a@b.co', evil: 'x', followup: { kind: 'service' } },
    transcript: [{ who: 'caller', text: 'hi' }, { who: 'root', text: 'x' }],
  });
  assert.deepEqual(s.history, [{ role: 'user', content: 'hi' }]);
  assert.equal(s.lead.evil, undefined);
  assert.equal(s.lead.name, 'A');
  assert.equal(s.transcript.length, 1);
});

test('booking-line mode is unchanged by default', async () => {
  const config = loadConfig({ PORT: '0', DEMO_TOKEN: 'demo' });
  assert.equal(config.appMode, 'booking-line');
  const app = createApp(config, { log: () => {}, now: fixedNow, clients: { calls: new MockCalls(), messages: new MockMessages(), mock: true } });
  assert.equal(app.frontDesk, null);
});

test('a reply stops at its first question and never speaks the caller\'s side', async () => {
  const frontDesk = createFrontDesk({ desk: desk(), mailer: new MemoryMailer(), now: fixedNow });
  let calls = 0;
  const agent = {
    async complete({ onToken }) {
      calls += 1;
      const text = 'Sure. May I have your name, please?Sure.Could you share your full name?Mehmet.';
      for (const tok of text.match(/.{1,7}/g)) onToken(tok);
      return { content: text, toolCalls: [{ id: 't1', name: 'save_lead', arguments: { name: 'Mehmet' } }] };
    },
  };
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), agentFactory: () => agent, desk: frontDesk });
  await session.handle({ type: 'setup', callSid: 'CA2', from: '+905550000001', customParameters: { mode: 'front-desk', greeting: 'Hi' } });
  await session.handle({ type: 'prompt', voicePrompt: 'Hello, I need help with WhatsApp replies.', last: true });
  const said = sent.filter((m) => m.type === 'text').map((m) => m.token).join('');
  assert.equal(said, 'Sure. May I have your name, please?');
  assert.equal(calls, 1, 'no extra round after the spoken reply');
  assert.equal(session.history.filter((m) => m.role === 'assistant').at(-1).content, 'Sure. May I have your name, please?');
  assert.equal(session.lead.name, undefined, 'a name the caller never said is not saved');
});

test('spelled-out emails are written out and stage directions are never spoken', async () => {
  const { spokenEmail, isStageDirection } = await import('../src/session.js');
  assert.equal(spokenEmail('Okay just email me. Faisal, faisal at al noor dash trading dot s a.'), 'faisal@alnoor-trading.sa');
  assert.equal(spokenEmail('mehmet at dentaplus dot com dot tr'), 'mehmet@dentaplus.com.tr');
  assert.equal(spokenEmail("I'm at the office now"), null);
  assert.equal(isStageDirection('Now end call.'), true);
  assert.equal(isStageDirection('Have a great day!'), false);

  const frontDesk = createFrontDesk({ desk: desk(), mailer: new MemoryMailer(), now: fixedNow });
  const agent = {
    async complete({ onToken }) {
      for (const tok of ['Thank you, Faisal. ', 'Have a great day!', 'Now end call.']) onToken(tok);
      return { content: 'x', toolCalls: [] };
    },
  };
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), agentFactory: () => agent, desk: frontDesk });
  await session.handle({ type: 'setup', callSid: 'CA3', from: '+905550000002', customParameters: { mode: 'front-desk', greeting: 'Hi' } });
  await session.handle({ type: 'prompt', voicePrompt: 'Thanks, bye.', last: true });
  const said = sent.filter((m) => m.type === 'text').map((m) => m.token).join('');
  assert.equal(said, 'Thank you, Faisal. Have a great day!');
});
