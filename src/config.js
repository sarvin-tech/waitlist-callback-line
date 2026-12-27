import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// overrides.business: an already-loaded business profile (skips the file).
export function loadConfig(env = process.env, overrides = {}) {
  const businessFile = env.BUSINESS_FILE || path.join(root, 'data/business.example.json');
  const appMode = env.APP_MODE === 'front-desk' ? 'front-desk' : 'booking-line';
  return {
    // booking-line = the waitlist booking demo (default). front-desk = the
    // ASAMENTIS sales front desk described in docs/FRONT_DESK.md.
    appMode,
    deskFile: env.DESK_FILE || path.join(root, 'data/asamentis.json'),
    // Private knowledge the front desk answers from. Kept out of git: a file
    // (default private/knowledge.md) or the DESK_KNOWLEDGE variable (plain
    // text, or base64 prefixed with "base64:").
    deskKnowledge: readKnowledge(env),
    mail: {
      resendKey: env.RESEND_API_KEY || '',
      from: env.SUMMARY_EMAIL_FROM || 'ASAMENTIS front desk <onboarding@resend.dev>',
      to: env.SUMMARY_EMAIL_TO || '',
    },
    // Front-desk web chat: optional access token, and a cap on chat turns per
    // instance per day so a public demo can't burn through the model quota.
    chatToken: env.CHAT_TOKEN || '',
    chatDailyCap: Number(env.CHAT_DAILY_TURN_CAP || 400),
    port: Number(env.PORT || 8080),
    publicUrl: (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
    business: overrides.business ?? JSON.parse(readFileSync(businessFile, 'utf8')),
    mockTwilio: env.MOCK_TWILIO === '1',
    validateSignatures: env.SKIP_SIGNATURE_CHECK !== '1',
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      phoneNumber: env.TWILIO_PHONE_NUMBER || '',
      whatsappFrom: env.TWILIO_WHATSAPP_FROM || '',
    },
    voice: {
      language: env.VOICE_LANGUAGE || 'en-US',
      ttsProvider: env.TTS_PROVIDER || '',
      voice: env.TTS_VOICE || '',
      transcriptionProvider: env.STT_PROVIDER || '',
      transcriptionLanguage: env.STT_LANGUAGE || '',
      // Front desk: extra reply languages, "code" or "code:voice", comma separated
      // (e.g. "tr-TR,ar-AE,de-DE"). Each uses TTS_PROVIDER unless it names a voice.
      languages: String(env.DESK_LANGUAGES || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => {
          const [code, voice] = x.split(':');
          return { code, voice: voice || '', ttsProvider: env.TTS_PROVIDER || '' };
        }),
    },
    llm: {
      provider: env.LLM_PROVIDER || 'scripted',
      apiKey: env.LLM_API_KEY || '',
      baseUrl: env.LLM_BASE_URL || '',
      model: env.LLM_MODEL || '',
      temperature: env.LLM_TEMPERATURE ? Number(env.LLM_TEMPERATURE) : undefined,
      reasoningEffort: env.LLM_REASONING_EFFORT || '',
      maxTokens: Number(env.LLM_MAX_TOKENS || 0),
      // Optional second provider, used when the first is rate limited.
      fallback: {
        apiKey: env.LLM_FALLBACK_API_KEY || '',
        baseUrl: env.LLM_FALLBACK_BASE_URL || '',
        model: env.LLM_FALLBACK_MODEL || '',
        reasoningEffort: env.LLM_FALLBACK_REASONING_EFFORT || '',
      },
      // Optional third provider (or the first one again with smaller models).
      fallback2: {
        apiKey: env.LLM_FALLBACK2_API_KEY || (env.LLM_FALLBACK2_BASE_URL === env.LLM_BASE_URL ? env.LLM_API_KEY || '' : ''),
        baseUrl: env.LLM_FALLBACK2_BASE_URL || '',
        model: env.LLM_FALLBACK2_MODEL || '',
        reasoningEffort: env.LLM_FALLBACK2_REASONING_EFFORT || '',
      },
    },
    handoffNumber: env.HANDOFF_PHONE_NUMBER || '',
    demoToken: env.DEMO_TOKEN || '',
    // Cap on judge-triggered demo calls across all numbers, per 24 hours.
    demoDailyCap: Number(env.DEMO_DAILY_CALL_CAP || 30),
    // How long the caller may stay silent before the agent checks in (ms,
    // plus the time it takes to say the last reply). 0 turns it off.
    silenceMs: env.SILENCE_TIMEOUT_MS === undefined ? 8000 : Number(env.SILENCE_TIMEOUT_MS) || 0,
  };
}

function readKnowledge(env) {
  const raw = env.DESK_KNOWLEDGE || '';
  if (raw) return raw.startsWith('base64:') ? Buffer.from(raw.slice(7), 'base64').toString('utf8') : raw;
  const file = env.DESK_KNOWLEDGE_FILE || path.join(root, 'private/knowledge.md');
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}
