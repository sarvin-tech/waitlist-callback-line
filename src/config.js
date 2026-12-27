import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const businessFile = env.BUSINESS_FILE || path.join(root, 'data/business.example.json');
  return {
    port: Number(env.PORT || 8080),
    publicUrl: (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
    business: JSON.parse(readFileSync(businessFile, 'utf8')),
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
    },
    llm: {
      provider: env.LLM_PROVIDER || 'scripted',
      apiKey: env.LLM_API_KEY || '',
      baseUrl: env.LLM_BASE_URL || '',
      model: env.LLM_MODEL || '',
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
