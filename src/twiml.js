export function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function attrs(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join('');
}

// <Connect><ConversationRelay> - hands the live call to our WebSocket.
export function relayTwiml({ wsUrl, actionUrl, greeting, voice, params = {}, hints = [], languages = [] }) {
  const relayAttrs = attrs({
    url: wsUrl,
    welcomeGreeting: greeting,
    welcomeGreetingInterruptible: 'any',
    language: voice.language,
    ttsProvider: voice.ttsProvider,
    voice: voice.voice,
    transcriptionProvider: voice.transcriptionProvider,
    // "multi" = detect the caller's language on every turn (front desk).
    transcriptionLanguage: voice.transcriptionLanguage,
    interruptible: 'any',
    reportInputDuringAgentSpeech: 'speech',
    ignoreBackchannel: 'true',
    dtmfDetection: 'true',
    // Names the speech recogniser would otherwise mishear (staff, services).
    hints: hints.length ? hints.join(',') : undefined,
  });
  const paramXml = Object.entries({ ...params, greeting })
    .filter(([, v]) => v)
    .map(([name, value]) => `<Parameter${attrs({ name, value })}/>`)
    .join('');
  // Extra languages the agent may answer in, each with its own voice settings.
  const langXml = languages.map((l) => `<Language${attrs({ code: l.code, ttsProvider: l.ttsProvider, voice: l.voice, transcriptionProvider: l.transcriptionProvider })}/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect${attrs({ action: actionUrl })}><ConversationRelay${relayAttrs}>${langXml}${paramXml}</ConversationRelay></Connect></Response>`;
}

export function sayTwiml(text, { dial } = {}) {
  const dialXml = dial ? `<Dial>${esc(dial)}</Dial>` : '<Hangup/>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(text)}</Say>${dialXml}</Response>`;
}
