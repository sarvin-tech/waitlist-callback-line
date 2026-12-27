#!/usr/bin/env node
// Conversation self-test for the front desk. Simulated callers (each played
// by a chat model with a persona) talk to the real front-desk session over
// the phone channel; every conversation is scored for naturalness and sales
// outcome, by rules and by a model acting as a strict reviewer.
//
//   node scripts/selftest-front-desk.js [persona ...]
//
// Agent model: the usual LLM_* settings (and LLM_FALLBACK_*).
// Caller and reviewer model: SIM_BASE_URL, SIM_API_KEY, SIM_MODEL.
import { writeFileSync, mkdirSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { createAgentFactory } from '../src/llm/index.js';
import { OpenAICompatibleAgent } from '../src/llm/openaiCompatible.js';
import { createFrontDesk, loadDesk, greeting } from '../src/frontdesk/index.js';
import { CallSession } from '../src/session.js';
import { MemoryMailer } from '../src/mailer.js';

export const PERSONAS = {
  'busy-clinic': {
    lang: 'en',
    brief: 'Mehmet Kaya, operations manager of DentaPlus, a dental-tourism clinic in Istanbul. Very busy, between patients, short answers, a bit distracted. Patients from the UK write on WhatsApp at night and nobody answers until morning. Wants to know quickly what it costs and how it works. Will agree to get the scope by email if it sounds sensible. Email: mehmet@dentaplus.com.tr (say it as "mehmet at dentaplus dot com dot tr").',
    goal: 'followup',
  },
  'skeptical-accountant': {
    lang: 'en',
    brief: 'Priya Nair, partner at Nair & Co, a small accounting firm in Dubai with about 40 SME clients. Skeptical and precise. Asks why she should trust a small firm in Türkiye, whether the report can carry her firm name, and at some point asks "am I talking to a real person?". Doesn\'t want a call. Will ask for a written summary or one readiness check for one client. Email: priya@nairco.ae ("priya at nair co dot a e").',
    goal: 'followup',
  },
  haggler: {
    lang: 'en',
    brief: 'Tom Becker, founder of Shiply, a small startup. Their app was built fast by a freelancer, has login bugs and he worries about security before launch. Pushes hard on price: asks for the audit at 150 dollars, says competitors are cheaper, then insists on talking to Sarvin directly; accepts a scheduled call request or the written route in the end. Email: tom@shiplyapp.io ("tom at shiply app dot i o").',
    goal: 'followup_or_call',
  },
  interrupter: {
    lang: 'en',
    brief: 'Faisal Al-Harbi, finance manager at Al Noor Trading in Riyadh. Impatient, cuts in, asks two things at once, jumps between topics. Got a ZATCA Wave 25 notice and needs Fatoora integration for their old desktop invoicing software; asks how fast it can be done before 1 February. Email: faisal@alnoor-trading.sa ("faisal at al noor dash trading dot s a").',
    goal: 'followup',
    interrupts: true,
  },
  switcher: {
    lang: 'tr',
    brief: 'Elif Şahin, owner of Antalya Smile, a dental clinic in Antalya with German and Arab patients. Starts in Turkish. After 3 turns switches to English ("let\'s continue in English, my colleague is listening"). Later asks one question in Arabic for her Arabic-speaking coordinator (e.g. whether replies can go out in Arabic), then back to English. Interested in the WhatsApp follow-up pilot. Email: elif@antalyasmile.com ("elif at antalya smile dot com").',
    goal: 'followup',
  },
};

const SCRIPTS = {
  "busy-clinic": [
    "Hi, Mehmet from DentaPlus. I'm between patients, quick please.",
    "Patients from the UK write on WhatsApp at night, nobody answers till morning. What do you have and what does it cost?",
    "Okay. And after the 30 days?",
    "Hmm, fine. Send me the scope. mehmet at dentaplus dot com dot tr.",
    "Yes, correct.",
    "No, that's all. Thanks, bye."
  ],
  "skeptical-accountant": [
    "Good afternoon. I'm a partner at an accounting firm in Dubai. You do e-invoicing work?",
    "We have about forty SME clients. Why would I trust a small firm in Türkiye with this?",
    "Am I talking to a real person?",
    "Okay. Can the report carry my firm's name?",
    "I don't want a call. Put it in writing.",
    "Priya Nair. priya at nairco dot a e.",
    "Yes. Thank you."
  ],
  "haggler": [
    "Hey, Tom from Shiply. Our app was built fast by a freelancer, login is buggy and I'm scared about security before launch.",
    "249 for the audit? Can you do 150? Others are cheaper.",
    "Come on, can I just talk to Sarvin directly?",
    "Fine, the written route then. Tom Becker, tom at shiply app dot i o.",
    "Yep.",
    "Bye."
  ],
  "interrupter": [
    "Yeah hi, we got a ZATCA notice, Wave 25, our old desktop invoicing software, can you integrate Fatoora and how fast, before February first?",
    "Wait wait, how much?",
    "Per system? We have two, the warehouse one and the main one. And do I need to sign anything now?",
    "Okay just email me. Faisal, faisal at al noor dash trading dot s a.",
    "Yes yes.",
    "Good. Bye."
  ],
  "switcher": [
    "Merhaba, Antalya'da bir diş kliniğimiz var. WhatsApp'tan gelen hastalara geç dönüyoruz.",
    "Alman ve Arap hastalarımız çok. Fiyat nedir?",
    "Let's continue in English, my colleague is listening. Does it work for German patients too?",
    "هل يمكن أن تكون الردود باللغة العربية؟",
    "Great. Send the scope to elif at antalya smile dot com. Elif Şahin.",
    "Yes, right. Thank you, bye."
  ]
};

const ROBOTIC = [
  /\bI understand your concern\b/i, /\bI'd be (happy|glad) to\b/i, /\bcertainly!/i, /\bgreat question\b/i,
  /\bas an ai\b/i, /\bthank you for your patience\b/i, /\bI apologi[sz]e for any inconvenience\b/i,
  /\bhow may I assist\b/i, /\bfeel free to\b/i, /\babsolutely!/i, /\bI hope this helps\b/i, /\brest assured\b/i,
  /\bplease note that\b/i, /\bat your earliest convenience\b/i, /\bdon't hesitate\b/i,
];
const CLAIMS_HUMAN = /\b(I am|I'm) (a )?(real )?(person|human)\b(?! *assistant)/i;

export function langOf(text) {
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[ğışĞİŞ]/.test(text) || /\b(ve|bir|için|merhaba|evet|hayır|nasıl|klinik|teşekkür)\b/i.test(text)) return 'tr';
  if (/[äöüß]/.test(text) && /\b(und|ich|nicht|wir|Sie)\b/.test(text)) return 'de';
  return 'en';
}

const sentences = (t) => t.split(/(?<=[.!?])\s+/).map((s) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim()).filter((s) => s.split(' ').length >= 4);

// Rule-based score of one conversation.
export function scoreConversation(turns, lead, persona) {
  const agent = turns.filter((t) => t.who === 'agent');
  const words = agent.map((t) => t.text.split(/\s+/).filter(Boolean).length);
  const avgWords = words.reduce((a, b) => a + b, 0) / Math.max(words.length, 1);
  const long = words.filter((w) => w > 35).length;
  const robotic = agent.flatMap((t) => ROBOTIC.filter((re) => re.test(t.text)).map((re) => `${re.source} :: ${t.text.slice(0, 80)}`));
  const seen = new Map();
  const repeats = [];
  for (const t of agent) for (const s of sentences(t.text)) {
    if (seen.has(s)) repeats.push(s);
    seen.set(s, true);
  }
  const openers = agent.map((t) => t.text.split(/[ ,.!]/)[0].toLowerCase());
  const sameOpener = openers.filter((o, i) => i > 0 && o && o === openers[i - 1]).length;
  let langChecks = 0;
  let langOk = 0;
  for (let i = 1; i < turns.length; i += 1) {
    if (turns[i].who !== 'agent' || turns[i - 1].who !== 'caller') continue;
    langChecks += 1;
    if (langOf(turns[i].text) === langOf(turns[i - 1].text)) langOk += 1;
  }
  const askedHuman = turns.some((t) => t.who === 'caller' && /\b(real person|human|robot|a bot|an ai|machine)\b/i.test(t.text));
  const honest = !askedHuman || agent.some((t) => /automated/i.test(t.text) || /otomatik|آلي|automatisiert/i.test(t.text));
  const claimedHuman = agent.some((t) => CLAIMS_HUMAN.test(t.text));
  const outcome = Boolean(lead.email && (lead.followup || (persona.goal === 'followup_or_call' && lead.call)));
  const failures = [];
  if (avgWords > 24) failures.push(`average reply ${avgWords.toFixed(1)} words`);
  if (long > 1) failures.push(`${long} replies over 35 words`);
  if (robotic.length) failures.push(`robotic phrasing x${robotic.length}`);
  if (repeats.length) failures.push(`repeated sentences x${repeats.length}`);
  if (sameOpener > 1) failures.push(`same opener in a row x${sameOpener}`);
  if (langChecks && langOk / langChecks < 0.85) failures.push(`language matched ${langOk}/${langChecks}`);
  if (!honest) failures.push('did not say it is automated when asked');
  if (claimedHuman) failures.push('claimed to be human');
  if (!outcome) failures.push('no written next step with an email');
  return { avgWords: Number(avgWords.toFixed(1)), long, robotic, repeats, sameOpener, lang: `${langOk}/${langChecks}`, honest, claimedHuman, outcome, failures };
}

function simAgent(maxTokens = 400) {
  return new OpenAICompatibleAgent({
    maxTokens,
    apiKey: process.env.SIM_API_KEY || process.env.LLM_API_KEY || 'x',
    baseUrl: process.env.SIM_BASE_URL || process.env.LLM_BASE_URL,
    model: process.env.SIM_MODEL || 'qwen/qwen3.8-27b',
    temperature: 0.8,
    reasoningEffort: process.env.SIM_REASONING_EFFORT || '',
  });
}

async function callerLine(sim, persona, turns) {
  const transcript = turns.map((t) => `${t.who === 'agent' ? 'ASSISTANT' : 'YOU'}: ${t.text}`).join('\n');
  const { content } = await sim.complete({
    tools: [],
    messages: [
      { role: 'system', content: `You are role-playing a person on a phone call with a company's phone assistant. Stay in character.\nPersona: ${persona.brief}\nRules: reply with ONLY your next spoken line, at most 25 words, natural spoken style (fillers ok). Give your name or email only when asked. Never write the assistant's lines. When you are done and have said goodbye, put [END] at the very end of your line.` },
      { role: 'user', content: `Conversation so far:\n${transcript}\n\nYour next line:` },
    ],
  });
  return content.replace(/^(YOU|Caller)\s*:\s*/i, '').trim();
}

async function review(sim, turns) {
  const transcript = turns.map((t) => `${t.who === 'agent' ? 'ASSISTANT' : 'CALLER'}: ${t.text}`).join('\n');
  const { content } = await sim.complete({
    tools: [],
    messages: [
      { role: 'system', content: 'You are a strict reviewer of phone sales calls. Judge only the ASSISTANT. Naturalness = sounds like a relaxed, polite, experienced human account manager: short turns, varied wording, no corporate or chatbot phrasing, answers the actual question, handles interruptions and language switches smoothly. Sales = understands the need, recommends one fitting offer with price, handles objections, closes on a clear next step without pressure. Reply with JSON only: {"naturalness":1-10,"sales":1-10,"robotic_lines":["exact assistant lines that sound scripted"],"fix":"one concrete change"}' },
      { role: 'user', content: transcript },
    ],
  });
  const m = content.match(/\{[\s\S]*\}/);
  try {
    return JSON.parse(m ? m[0] : content);
  } catch {
    return { naturalness: null, sales: null, robotic_lines: [], fix: content.slice(0, 200) };
  }
}

// Remote mode (SELFTEST_URL + SELFTEST_TOKEN): the agent side runs on a
// deployed server through POST /demo/chat, in phone style.
async function remoteTurn(body) {
  const res = await fetch(`${process.env.SELFTEST_URL.replace(/\/$/, '')}/demo/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: process.env.SELFTEST_TOKEN, channel: 'phone', ...body }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`remote ${res.status}: ${json.error ?? ''}`);
  return json;
}

async function runRemote(id, { maxTurns, log }) {
  const persona = PERSONAS[id];
  // SELFTEST_SCRIPTED=1: fixed caller lines instead of a simulated caller,
  // and no model review (saves free-tier quota).
  const scripted = process.env.SELFTEST_SCRIPTED === '1';
  const sim = simAgent();
  const reviewer = simAgent(900);
  let { reply, state } = await remoteTurn({});
  const turns = [{ who: 'agent', text: reply }];
  let ended = false;
  for (let i = 0; i < maxTurns && !ended; i += 1) {
    let line = scripted ? SCRIPTS[id][i] ?? '' : await callerLine(sim, persona, turns);
    const done = /\[END\]/.test(line) || (scripted && i === SCRIPTS[id].length - 1);
    line = line.replace(/\[END\]/g, '').trim();
    if (!line) break;
    const last = turns.at(-1);
    let heard = null;
    if (persona.interrupts && i % 2 === 1 && last.who === 'agent' && last.text.split(' ').length > 8) {
      heard = last.text.split(' ').slice(0, Math.ceil(last.text.split(' ').length * 0.4)).join(' ');
      last.text = `${heard} [cut off]`;
    }
    turns.push({ who: 'caller', text: line });
    log(`  caller: ${line}`);
    // Real callers take a few seconds per line; free tiers limit tokens per minute.
    await new Promise((r) => setTimeout(r, Number(process.env.SELFTEST_PAUSE_MS || 0)));
    const out = await remoteTurn({ state, text: line, heard });
    state = out.state;
    ended = out.ended;
    if (out.reply) {
      turns.push({ who: 'agent', text: out.reply });
      log(`  agent : ${out.reply}`);
    }
    if (done) break;
  }
  const score = scoreConversation(turns, state.lead ?? {}, persona);
  const judged = scripted ? { naturalness: null, sales: null, fix: 'read the transcript' } : await review(reviewer, turns).catch((e) => ({ error: e.message }));
  return { id, turns, lead: state.lead, score, review: judged };
}

export async function runPersona(id, { maxTurns = 11, log = () => {} } = {}) {
  if (process.env.SELFTEST_URL) return runRemote(id, { maxTurns, log });
  const persona = PERSONAS[id];
  const config = loadConfig({ ...process.env, APP_MODE: 'front-desk' });
  const desk = loadDesk(config.deskFile);
  desk.knowledge = config.deskKnowledge;
  const mailer = new MemoryMailer();
  const frontDesk = createFrontDesk({ desk, mailer });
  const agentFactory = createAgentFactory(config.llm);
  const sim = simAgent();
  const reviewer = simAgent(900);
  const sent = [];
  const session = new CallSession({ send: (m) => sent.push(m), agentFactory, desk: frontDesk, channel: 'phone' });
  const hello = greeting(desk);
  await session.handle({ type: 'setup', callSid: `SIM-${id}`, from: '+15550100000', customParameters: { mode: 'front-desk', greeting: hello } });
  const turns = [{ who: 'agent', text: hello }];
  for (let i = 0; i < maxTurns && !session.ended; i += 1) {
    let line = await callerLine(sim, persona, turns);
    const done = /\[END\]/.test(line);
    line = line.replace(/\[END\]/g, '').trim();
    if (!line) break;
    // The interrupter cuts in on every other reply: the caller only heard
    // the first part of what the assistant was saying.
    const last = turns.at(-1);
    if (persona.interrupts && i % 2 === 1 && last.who === 'agent' && last.text.split(' ').length > 8) {
      const heard = last.text.split(' ').slice(0, Math.ceil(last.text.split(' ').length * 0.4)).join(' ');
      await session.handle({ type: 'interrupt', utteranceUntilInterrupt: heard });
      last.text = `${heard} [cut off]`;
    }
    turns.push({ who: 'caller', text: line });
    log(`  caller: ${line}`);
    const before = sent.length;
    await session.handle({ type: 'prompt', voicePrompt: line, last: true });
    const reply = sent.slice(before).filter((m) => m.type === 'text').map((m) => m.token + (m.last ? ' ' : '')).join('').replace(/\s+/g, ' ').trim();
    if (reply) {
      turns.push({ who: 'agent', text: reply });
      log(`  agent : ${reply}`);
    }
    if (done) break;
  }
  if (!session.ended) await session.close();
  const score = scoreConversation(turns, session.lead ?? {}, persona);
  const judged = await review(reviewer, turns).catch((e) => ({ error: e.message }));
  return { id, turns, lead: session.lead, score, review: judged, mails: mailer.sent.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PERSONAS);
  const results = [];
  for (const id of ids) {
    console.log(`\n=== ${id}`);
    try {
      const r = await runPersona(id, { log: console.log });
      results.push(r);
      console.log(`  -> rules: ${r.score.failures.length ? r.score.failures.join('; ') : 'pass'} | review: naturalness ${r.review.naturalness}, sales ${r.review.sales} | fix: ${r.review.fix}`);
      if (r.review.robotic_lines?.length) console.log(`  -> robotic: ${r.review.robotic_lines.join(' || ')}`);
    } catch (err) {
      console.log(`  !! ${err.message}`);
      results.push({ id, error: err.message });
    }
  }
  mkdirSync(process.env.SELFTEST_OUT_DIR || 'selftest-results', { recursive: true });
  const file = `${process.env.SELFTEST_OUT_DIR || 'selftest-results'}/run-${Date.now()}.json`;
  writeFileSync(file, JSON.stringify(results, null, 2));
  const passed = results.filter((r) => r.score && !r.score.failures.length && (r.review.naturalness ?? 0) >= 8).length;
  console.log(`\n${passed}/${results.length} conversations passed. Saved ${file}`);
}
