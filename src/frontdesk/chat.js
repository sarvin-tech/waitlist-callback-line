import { CallSession } from '../session.js';
import { greeting } from './index.js';

// The website chat version of the front desk. It is stateless on the server:
// the browser keeps the conversation state and sends it back with each
// message, so it also runs on serverless hosts. The same CallSession, prompt
// and tools as a phone call are used; only the channel differs.
const MAX_HISTORY = 80;
const MAX_TEXT = 600;
const LEAD_KEYS = ['name', 'email', 'company', 'country', 'need', 'service_id', 'budget', 'timeline', 'notes', 'outcome'];

export function startChat({ frontDesk, now = () => new Date() }) {
  const text = greeting(frontDesk.desk);
  return {
    reply: text,
    ended: false,
    state: {
      history: [{ role: 'assistant', content: text }],
      lead: { followup: null, call: null, outcome: null },
      transcript: [{ at: now().toISOString(), who: 'agent', text }],
      startedAt: now().toISOString(),
    },
  };
}

// channel 'phone' runs the phone-call style (used by the conversation
// self-test); heard = the caller cut in after these words of the last reply.
export async function chatTurn({ frontDesk, agentFactory, state, text, channel = 'web', heard = null, log = () => {} }) {
  const s = sanitiseState(state);
  const words = String(text ?? '').trim().slice(0, MAX_TEXT);
  if (!words) return { reply: '', ended: false, state: s };
  if (s.history.length >= MAX_HISTORY) {
    const session = makeSession({ frontDesk, agentFactory, s, log });
    const mail = await session.summarise();
    return { reply: 'This chat has reached its length limit. Sarvin has your details and will reply by email.', ended: true, state: exportState(session, s), mail };
  }
  const sent = [];
  const session = makeSession({ frontDesk, agentFactory, s, log, send: (m) => sent.push(m), channel });
  if (heard) await session.handle({ type: 'interrupt', utteranceUntilInterrupt: String(heard).slice(0, MAX_TEXT) });
  await session.onUserText(words);
  const reply = sent
    .filter((m) => m.type === 'text')
    .map((m) => m.token + (m.last ? ' ' : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const ended = sent.some((m) => m.type === 'end');
  const mail = ended ? await session.summaryDone : undefined;
  return { reply, ended, state: exportState(session, s), mail };
}

// The visitor closed the chat: email what we have.
export async function endChat({ frontDesk, agentFactory, state, log = () => {} }) {
  const s = sanitiseState(state);
  const session = makeSession({ frontDesk, agentFactory, s, log });
  const mail = await session.summarise();
  return { ended: true, state: exportState(session, s), mail };
}

function makeSession({ frontDesk, agentFactory, s, log, send = () => {}, channel = 'web' }) {
  const session = new CallSession({ send, agentFactory, desk: frontDesk, channel: channel === 'phone' ? 'phone' : 'web', log, transcript: s.transcript });
  session.lead = s.lead;
  session.startedAt = s.startedAt;
  session.handle({ type: 'setup', callSid: 'web-chat', customParameters: {} });
  session.transcript.pop(); // setup records a "(greeting)" placeholder; the real greeting is already there
  session.history.push(...s.history);
  // The offline scripted agent keeps its place in the conversation in a small
  // JSON object; carry it too. Chat models need nothing beyond the history.
  if (session.agent?.st && s.agentState) Object.assign(session.agent.st, s.agentState);
  return session;
}

function exportState(session, s) {
  const out = { history: session.history.slice(1), lead: session.lead, transcript: session.transcript.slice(-MAX_HISTORY * 2), startedAt: s.startedAt };
  if (session.agent?.st) out.agentState = session.agent.st;
  return out;
}

export function sanitiseState(state) {
  const st = state && typeof state === 'object' ? state : {};
  const str = (v, n = 2000) => (typeof v === 'string' ? v.slice(0, n) : null);
  const history = (Array.isArray(st.history) ? st.history : [])
    .slice(-MAX_HISTORY)
    .filter((m) => m && ['user', 'assistant', 'tool'].includes(m.role))
    .map((m) => {
      const out = { role: m.role, content: str(m.content) };
      if (m.role === 'tool') out.tool_call_id = str(m.tool_call_id, 100) ?? 'call';
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        out.tool_calls = m.tool_calls.slice(0, 5).map((c) => ({
          id: str(c?.id, 100) ?? 'call',
          type: 'function',
          function: { name: str(c?.function?.name, 60) ?? '', arguments: str(c?.function?.arguments, 2000) ?? '{}' },
        }));
      }
      return out;
    });
  // Drop a leading tool message whose call was cut off by the slice above.
  while (history.length && history[0].role === 'tool') history.shift();
  const raw = st.lead && typeof st.lead === 'object' ? st.lead : {};
  const lead = { followup: null, call: null, outcome: null };
  for (const k of LEAD_KEYS) if (str(raw[k], 500)) lead[k] = str(raw[k], 500);
  if (raw.followup && typeof raw.followup === 'object') {
    lead.followup = { kind: str(raw.followup.kind, 20), service_id: str(raw.followup.service_id, 60), topic: str(raw.followup.topic, 500), price: str(raw.followup.price, 40) };
  }
  if (raw.call && typeof raw.call === 'object') {
    lead.call = { preferred_times: str(raw.call.preferred_times, 300), timezone: str(raw.call.timezone, 60), reason: str(raw.call.reason, 300) };
  }
  if (raw.summarySent === true) lead.summarySent = true;
  const transcript = (Array.isArray(st.transcript) ? st.transcript : [])
    .slice(-MAX_HISTORY * 2)
    .filter((t) => t && ['caller', 'agent', 'tool', 'event'].includes(t.who))
    .map((t) => ({ at: str(t.at, 40) ?? '', who: t.who, text: str(t.text, 2000) ?? '' }));
  const agentJson = st.agentState && typeof st.agentState === 'object' ? JSON.stringify(st.agentState) : '';
  const agentState = agentJson && agentJson.length < 4000 ? JSON.parse(agentJson) : null;
  return { history, lead, transcript, agentState, startedAt: str(st.startedAt, 40) ?? new Date().toISOString() };
}
