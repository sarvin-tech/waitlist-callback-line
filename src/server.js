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
import { spoken } from './time.js';

export function createApp(config, deps = {}) {
  const log = deps.log ?? ((...a) => console.log(new Date().toISOString(), ...a));
  const scheduler = deps.scheduler ?? new Scheduler({ business: config.business, now: deps.now });
  const clients = deps.clients ?? createTwilioClients(config);
  const dialer = new WaitlistDialer({ scheduler, calls: clients.calls, publicUrl: config.publicUrl, log, now: deps.now });
  const agentFactory = deps.agentFactory ?? createAgentFactory(config.llm);
  const calls = []; // { callSid, mode, transcript }
  const demoCalls = new Map(); // phone -> last trigger time
  const wsUrl = `${config.publicUrl.replace(/^http/, 'ws')}/relay`;
  const hints = [config.business.name, ...config.business.staff.map((s) => s.name), ...config.business.services.map((s) => s.name)]
    .map((h) => String(h).replace(/,/g, ' ').trim())
    .filter(Boolean);

  const verify = (req, params) => {
    if (!config.validateSignatures) return true;
    const sig = req.headers['x-twilio-signature'];
    if (!sig || !config.twilio.authToken) return false;
    const url = req.url.startsWith('/relay') ? `${config.publicUrl.replace(/^http/, 'ws')}${req.url}` : `${config.publicUrl}${req.url}`;
    return twilio.validateRequest(config.twilio.authToken, sig, url, params);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const body = req.method === 'POST' ? await readBody(req) : {};
      const send = (status, type, text) => {
        res.writeHead(status, { 'content-type': type });
        res.end(text);
      };
      const xml = (text) => send(200, 'text/xml', text);

      if (url.pathname.startsWith('/voice/') && !verify(req, body)) return send(403, 'text/plain', 'invalid signature');

      switch (`${req.method} ${url.pathname}`) {
        case 'GET /health':
          return send(200, 'application/json', JSON.stringify({ ok: true, twilio: clients.mock ? 'mock' : 'live', llm: config.llm.provider }));

        case 'POST /voice/incoming':
          return xml(
            relayTwiml({
              wsUrl,
              actionUrl: `${config.publicUrl}/voice/after`,
              greeting: `Hi, thanks for calling ${config.business.name}. I can book, move or cancel an appointment. How can I help?`,
              voice: config.voice,
              hints,
              params: { mode: 'inbound' },
            }),
          );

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
          if (handoff.reasonCode === 'live-agent-handoff') {
            if (config.handoffNumber) return xml(sayTwiml('Connecting you to the shop now.', { dial: config.handoffNumber }));
            return xml(sayTwiml('Nobody is free to pick up right now. The shop will call you back soon. Goodbye.'));
          }
          return xml('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
        }

        case 'POST /demo/call-me': {
          // Lets a judge trigger a call to their own phone, which opens the
          // same booking conversation as dialling in.
          if (!config.demoToken || body.token !== config.demoToken) return send(403, 'text/plain', 'bad token');
          const to = String(body.to || '').replace(/[\s()-]/g, '');
          if (!/^\+[1-9]\d{7,14}$/.test(to)) return send(400, 'text/plain', 'use E.164, e.g. +15551234567');
          const last = demoCalls.get(to) ?? 0;
          if (Date.now() - last < 10 * 60 * 1000) return send(429, 'text/plain', 'one demo call per number every 10 minutes');
          demoCalls.set(to, Date.now());
          const call = await clients.calls.create({ to, url: `${config.publicUrl}/voice/incoming` });
          return send(200, 'application/json', JSON.stringify({ calling: to, sid: call.sid }));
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
  });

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

  return { server, scheduler, dialer, clients, calls, wss };
}

function readBody(req) {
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const app = createApp(config);
  if (process.env.SEED_DEMO === '1') seedDemo(app.scheduler, process.env);
  app.server.listen(config.port, () => {
    console.log(`listening on :${config.port}  public=${config.publicUrl}  twilio=${app.clients.mock ? 'mock' : 'live'}  llm=${config.llm.provider}`);
  });
}
