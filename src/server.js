import http from 'node:http';
import { WebSocketServer } from 'ws';
import twilio from 'twilio';
import { loadConfig } from './config.js';
import { Scheduler } from './scheduler.js';
import { WaitlistDialer } from './waitlistDialer.js';
import { CallSession } from './session.js';
import { createTwilioClients } from './twilio/clients.js';
import { relayTwiml, sayTwiml, esc } from './twiml.js';
import { createAgentFactory } from './llm/index.js';
import { seedDemo } from './seed.js';
import { spoken, addDays } from './time.js';
import { createMailer } from './mailer.js';
import { createFrontDesk, loadDesk, greeting as deskGreeting } from './frontdesk/index.js';
import { frontDeskRoutes } from './frontdesk/routes.js';

export function createApp(config, deps = {}) {
  const log = deps.log ?? ((...a) => console.log(new Date().toISOString(), ...a));
  const scheduler = deps.scheduler ?? new Scheduler({ business: config.business, now: deps.now });
  const clients = deps.clients ?? createTwilioClients(config);
  const dialer = new WaitlistDialer({ scheduler, calls: clients.calls, publicUrl: config.publicUrl, log, now: deps.now });
  const agentFactory = deps.agentFactory ?? createAgentFactory(config.llm);
  const calls = []; // { callSid, mode, transcript }
  const demoCalls = new Map(); // phone -> last trigger time
  const demoLog = []; // trigger times, for the daily cap

  // Shared checks for judge-triggered calls: token, number format, one call
  // per number per 10 minutes, and a daily cap so a leaked token can't run up
  // a bill.
  const demoCheck = (body) => {
    if (!config.demoToken || body.token !== config.demoToken) return { status: 403, text: 'bad token' };
    const to = String(body.to || '').replace(/[\s().-]/g, '');
    if (!/^\+[1-9]\d{7,14}$/.test(to)) return { status: 400, text: 'use E.164, e.g. +15551234567' };
    const now = Date.now();
    while (demoLog.length && now - demoLog[0] > 24 * 3600 * 1000) demoLog.shift();
    if (demoLog.length >= config.demoDailyCap) return { status: 429, text: 'daily demo call limit reached, try again tomorrow' };
    if (now - (demoCalls.get(to) ?? 0) < 10 * 60 * 1000) return { status: 429, text: 'one demo call per number every 10 minutes' };
    demoCalls.set(to, now);
    demoLog.push(now);
    return { to };
  };
  // Front desk mode (APP_MODE=front-desk): the same relay pipeline answers as
  // the ASAMENTIS sales front desk instead of the booking line.
  let frontDesk = null;
  let deskRoutes = null;
  if (config.appMode === 'front-desk') {
    const desk = deps.desk ?? loadDesk(config.deskFile);
    if (config.mail.to) desk.summaryTo = config.mail.to;
    if (config.deskKnowledge && !desk.knowledge) desk.knowledge = config.deskKnowledge;
    const mailer = deps.mailer ?? createMailer(config.mail, { log });
    frontDesk = createFrontDesk({ desk, mailer, log, now: deps.now });
    frontDesk.multilingual = config.voice.languages.length > 0 || config.voice.transcriptionLanguage === 'multi';
    frontDesk.mailer = mailer;
    deskRoutes = frontDeskRoutes({ config, frontDesk, agentFactory, log });
  }
  const wsUrl = `${config.publicUrl.replace(/^http/, 'ws')}/relay`;
  const hints = (frontDesk
    ? [frontDesk.desk.company, frontDesk.desk.owner, ...frontDesk.desk.services.map((s) => s.name)]
    : [config.business.name, ...config.business.staff.map((s) => s.name), ...config.business.services.map((s) => s.name)])
    .map((h) => String(h).replace(/,/g, ' ').trim())
    .filter(Boolean);

  const verify = (req, params) => {
    if (!config.validateSignatures) return true;
    const sig = req.headers['x-twilio-signature'];
    if (!sig || !config.twilio.authToken) return false;
    const url = req.url.startsWith('/relay') ? `${config.publicUrl.replace(/^http/, 'ws')}${req.url}` : `${config.publicUrl}${req.url}`;
    return twilio.validateRequest(config.twilio.authToken, sig, url, params);
  };

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const body = req.method === 'POST' ? await readBody(req) : {};
      const send = (status, type, text) => {
        res.writeHead(status, { 'content-type': type });
        res.end(text);
      };
      const xml = (text) => send(200, 'text/xml', text);

      if (url.pathname.startsWith('/voice/') && !verify(req, body)) return send(403, 'text/plain', 'invalid signature');
      if (deskRoutes && (await deskRoutes(req, url, body, send))) return;

      switch (`${req.method} ${url.pathname}`) {
        case 'GET /health':
          return send(200, 'application/json', JSON.stringify({ ok: true, mode: config.appMode, twilio: clients.mock ? 'mock' : 'live', llm: config.llm.provider, ...(frontDesk ? { email: frontDesk.mailer.mock ? 'mock' : 'live' } : {}) }));

        case 'POST /voice/incoming': {
          // A judge-triggered "call me" is an outbound call into the same
          // flow; the person on the line is then "To", not "From".
          const outbound = String(body.Direction || '').startsWith('outbound');
          if (frontDesk) {
            return xml(
              relayTwiml({
                wsUrl,
                actionUrl: `${config.publicUrl}/voice/after`,
                greeting: deskGreeting(frontDesk.desk),
                voice: config.voice,
                hints,
                languages: config.voice.languages,
                params: { mode: 'front-desk', caller: outbound ? body.To : body.From },
              }),
            );
          }
          return xml(
            relayTwiml({
              wsUrl,
              actionUrl: `${config.publicUrl}/voice/after`,
              greeting: `Hi, thanks for calling ${config.business.name}. I can book, move or cancel an appointment. How can I help?`,
              voice: config.voice,
              hints,
              params: { mode: 'inbound', caller: outbound ? body.To : body.From },
            }),
          );
        }

        case 'POST /voice/outbound': {
          const offer = dialer.get(url.searchParams.get('offer'));
          if (!offer || offer.status !== 'calling') return xml(sayTwiml('Sorry, this offer is no longer available. Goodbye.'));
          if (String(body.AnsweredBy || '').startsWith('machine') || body.AnsweredBy === 'fax') {
            return xml(sayTwiml(`Hi, this is ${config.business.name}. A spot opened up but we missed you, so we will offer it to the next person. You stay on the waitlist.`));
          }
          const service = config.business.services.find((s) => s.id === offer.serviceId)?.name ?? 'appointment';
          return xml(
            relayTwiml({
              wsUrl,
              actionUrl: `${config.publicUrl}/voice/after`,
              greeting: `Hi ${offer.customerName}, this is ${config.business.name}. You are on our waitlist, and a ${service.toLowerCase()} spot just opened on ${spoken(offer.slot.start)}. Would you like it?`,
              voice: config.voice,
              hints,
              params: { mode: 'waitlist-offer', offerId: offer.id },
            }),
          );
        }

        case 'POST /voice/status': {
          const status = body.CallStatus;
          if (['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(status)) {
            await dialer.callEnded(url.searchParams.get('offer'), status);
          }
          return send(204, 'text/plain', '');
        }

        case 'POST /voice/after': {
          let handoff = {};
          try {
            handoff = JSON.parse(body.HandoffData || '{}');
          } catch {
            handoff = {};
          }
          if (handoff.reasonCode === 'live-agent-handoff' && !frontDesk) {
            if (config.handoffNumber) return xml(sayTwiml('Connecting you to the shop now.', { dial: config.handoffNumber }));
            return xml(sayTwiml('Nobody is free to pick up right now. The shop will call you back soon. Goodbye.'));
          }
          return xml('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
        }

        case 'POST /demo/call-me': {
          // Lets a judge trigger a call to their own phone, which opens the
          // same booking conversation as dialling in.
          const check = demoCheck(body);
          if (!check.to) return send(check.status, 'text/plain', check.text);
          const call = await clients.calls.create({ to: check.to, url: `${config.publicUrl}/voice/incoming` });
          return send(200, 'application/json', JSON.stringify({ calling: check.to, sid: call.sid }));
        }

        case 'POST /demo/waitlist-call': {
          if (frontDesk) return send(404, 'text/plain', 'not found');
          // The judge plays the waitlisted customer: a placeholder booking is
          // made on the next open day, the judge joins the waitlist for that
          // exact time, the booking is cancelled, and the line calls the judge
          // with the freed slot (only the judge; a "no" is not passed on).
          const check = demoCheck(body);
          if (!check.to) return send(check.status, 'text/plain', check.text);
          const name = String(body.name || '').replace(/[^\p{L} '-]/gu, '').trim().slice(0, 30) || 'there';
          const tomorrow = addDays(scheduler.today().date, 1);
          const [slot] = scheduler.findSlots({ serviceId: config.business.services[0].id, date: tomorrow, days: 7, limit: 1 });
          if (!slot) return send(409, 'text/plain', 'no open slot in the next week to demo with');
          const placeholder = scheduler.book({ serviceId: slot.serviceId, start: slot.start, staffId: slot.staffId, customerName: 'Jordan (demo booking)', customerPhone: null, source: 'demo' });
          const [date, time] = slot.start.split('T');
          const entry = scheduler.joinWaitlist({ serviceId: slot.serviceId, date, earliest: time, latest: time, customerName: name, customerPhone: check.to });
          const { freed } = scheduler.cancel(placeholder.id, { reason: 'demo', notify: false });
          const others = scheduler.waitlist.filter((w) => w.id !== entry.id).map((w) => w.id);
          const offer = await dialer.offerSlot(freed, others, { ignoreWindow: true, chain: false });
          if (!offer) return send(409, 'text/plain', 'could not start the waitlist call');
          return send(200, 'application/json', JSON.stringify({ calling: check.to, slot: spoken(slot.start), offer: offer.id }));
        }

        case 'GET /demo': {
          return send(200, 'text/html; charset=utf-8', demoPageHtml(config.business.name, url.searchParams.get('token') || ''));
        }

        case 'GET /demo/state': {
          if (!config.demoToken || url.searchParams.get('token') !== config.demoToken) return send(403, 'text/plain', 'bad token');
          return send(200, 'application/json', JSON.stringify(publicState(scheduler, dialer, calls), null, 2));
        }

        case 'GET /dashboard': {
          if (!config.demoToken || url.searchParams.get('token') !== config.demoToken) return send(403, 'text/plain', 'bad token');
          return send(200, 'text/html; charset=utf-8', dashboardHtml(config.business.name, publicState(scheduler, dialer, calls)));
        }

        default:
          return send(404, 'text/plain', 'not found');
      }
    } catch (err) {
      log('http error', err);
      res.writeHead(500);
      res.end('error');
    }
  };
  const server = http.createServer(handler);

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/relay') || !verify(req, {})) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const transcript = [];
      const session = new CallSession({
        send: (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)),
        scheduler,
        dialer,
        messages: clients.messages,
        agentFactory,
        log,
        transcript,
        silenceMs: config.silenceMs,
        desk: frontDesk,
      });
      const entry = { callSid: null, mode: null, transcript, startedAt: new Date().toISOString() };
      calls.unshift(entry);
      calls.length = Math.min(calls.length, 20);
      ws.on('message', async (data) => {
        await session.handle(data.toString());
        entry.callSid ??= session.callSid;
        entry.mode ??= session.mode;
      });
      ws.on('close', () => {
        session.close();
        log('call socket closed', session.callSid);
      });
    });
  });

  return { server, handler, scheduler, dialer, clients, calls, wss, frontDesk };
}

function readBody(req) {
  // Serverless hosts (e.g. Vercel) may have parsed the body already.
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
    const text = String(req.body);
    try {
      return Promise.resolve(JSON.parse(text));
    } catch {
      return Promise.resolve(Object.fromEntries(new URLSearchParams(text)));
    }
  }
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      const type = req.headers['content-type'] || '';
      if (type.includes('application/json')) {
        try {
          return resolve(JSON.parse(data || '{}'));
        } catch {
          return resolve({});
        }
      }
      resolve(Object.fromEntries(new URLSearchParams(data)));
    });
    req.on('error', reject);
  });
}

const mask = (p) => (p ? `${p.slice(0, 3)}•••${p.slice(-2)}` : 'hidden');

function publicState(scheduler, dialer, calls) {
  return {
    today: scheduler.today(),
    appointments: scheduler.appointments
      .slice()
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((a) => ({ id: a.id, start: a.start, service: a.serviceName, with: a.staffName, name: a.customerName, phone: mask(a.customerPhone), status: a.status, source: a.source })),
    waitlist: scheduler.waitlist.map((w) => ({ id: w.id, date: w.date, service: w.serviceId, name: w.customerName, phone: mask(w.customerPhone), status: w.status })),
    offers: [...dialer.offers.values()].map((o) => ({ id: o.id, slot: o.slot.start, name: o.customerName, status: o.status })),
    calls,
  };
}

function dashboardHtml(name, s) {
  const rows = (items, cols) =>
    items.map((i) => `<tr>${cols.map((c) => `<td>${esc(i[c] ?? '')}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}">none</td></tr>`;
  const table = (title, items, cols) => `<h2>${title}</h2><table><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr>${rows(items, cols)}</table>`;
  const transcripts = s.calls
    .map((c) => `<h3>${esc(c.mode ?? 'call')} ${esc(c.callSid ?? '')}</h3><ol>${c.transcript.map((t) => `<li><b>${esc(t.who)}</b>: ${esc(t.text)}</li>`).join('')}</ol>`)
    .join('');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>${esc(name)} line</title>
<style>body{font:15px system-ui;margin:24px;max-width:1000px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left}li{margin:2px 0}</style>
<h1>${esc(name)} phone line</h1><p>Local time ${esc(s.today.date)} ${esc(s.today.time)}. Refreshes every 3 s.</p>
${table('Appointments', s.appointments, ['start', 'service', 'with', 'name', 'phone', 'status', 'source'])}
${table('Waitlist', s.waitlist, ['date', 'service', 'name', 'phone', 'status'])}
${table('Waitlist calls', s.offers, ['slot', 'name', 'status'])}
<h2>Live transcripts</h2>${transcripts || '<p>No calls yet.</p>'}`;
}

function demoPageHtml(name, token) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(name)} — try the line</title>
<style>body{font:16px system-ui;margin:24px auto;max-width:640px;padding:0 16px;line-height:1.45}label{display:block;margin:12px 0 4px;font-weight:600}input{font:inherit;padding:8px;width:100%;box-sizing:border-box}button{font:inherit;padding:10px 14px;margin:14px 8px 0 0;cursor:pointer}#out{margin-top:16px;padding:10px;background:#f3f3f3;white-space:pre-wrap}</style>
<h1>${esc(name)} phone line</h1>
<p>This demo shop uses an AI receptionist on Twilio Conversation Relay. Enter your phone number and pick a call:</p>
<ul><li><b>Booking call</b>: the line rings you; ask for a haircut, move it, cancel it, or ask for a person.</li>
<li><b>Waitlist callback</b>: you play a customer on the waitlist. A booking is cancelled and the line calls you to offer the freed slot. Say yes (or press 1) to take it, no (or press 2) to pass.</li></ul>
<form id="f"><label for="to">Your phone (E.164, e.g. +15551234567)</label><input id="to" required placeholder="+15551234567">
<label for="nm">Your first name (for the waitlist call)</label><input id="nm" maxlength="30" placeholder="Sam">
<label for="tk">Demo token (from the testing instructions)</label><input id="tk" required value="${esc(token)}">
<button type="button" data-k="call-me">Call me: booking line</button><button type="button" data-k="waitlist-call">Call me: waitlist offer</button></form>
<div id="out" hidden></div>
<p><a id="dash" href="#">Open the live dashboard</a> (appointments, waitlist, callbacks, transcripts).</p>
<script>
const $=(i)=>document.getElementById(i);
$('dash').onclick=(e)=>{e.preventDefault();location.href='/dashboard?token='+encodeURIComponent($('tk').value)};
document.querySelectorAll('button[data-k]').forEach((b)=>b.onclick=async()=>{
  const out=$('out');out.hidden=false;out.textContent='Starting the call...';
  const r=await fetch('/demo/'+b.dataset.k,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:$('tk').value,to:$('to').value,name:$('nm').value})});
  const t=await r.text();
  if(!r.ok){out.textContent='Could not call: '+t;return}
  const j=JSON.parse(t);out.textContent='Calling '+j.calling+(j.slot?' with the '+j.slot+' slot':'')+'. Pick up in a few seconds.';
});
</script>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const app = createApp(config);
  if (process.env.SEED_DEMO === '1') seedDemo(app.scheduler, process.env);
  app.server.listen(config.port, () => {
    console.log(`listening on :${config.port}  public=${config.publicUrl}  twilio=${app.clients.mock ? 'mock' : 'live'}  llm=${config.llm.provider}`);
  });
}
