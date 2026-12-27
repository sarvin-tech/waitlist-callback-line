// Thin wrappers around the Twilio REST API so the rest of the app can be
// tested with in-memory fakes. Credentials only ever come from env vars.
import twilio from 'twilio';

export function createTwilioClients(config) {
  if (!config.twilio.accountSid || !config.twilio.authToken || config.mockTwilio) {
    return { calls: new MockCalls(), messages: new MockMessages(), mock: true };
  }
  const client = twilio(config.twilio.accountSid, config.twilio.authToken);
  return {
    mock: false,
    calls: {
      async create({ to, url, statusCallback }) {
        const call = await client.calls.create({
          to,
          from: config.twilio.phoneNumber,
          url,
          method: 'POST',
          statusCallback,
          statusCallbackMethod: 'POST',
          statusCallbackEvent: ['completed'],
          machineDetection: 'Enable',
          timeout: 25,
        });
        return { sid: call.sid };
      },
    },
    messages: {
      async create({ to, body, channel }) {
        const useWhatsApp = channel === 'whatsapp' && config.twilio.whatsappFrom;
        const msg = await client.messages.create({
          to: useWhatsApp ? `whatsapp:${to}` : to,
          from: useWhatsApp ? `whatsapp:${config.twilio.whatsappFrom}` : config.twilio.phoneNumber,
          body,
        });
        return { sid: msg.sid, channel: useWhatsApp ? 'whatsapp' : 'sms' };
      },
    },
  };
}

export class MockCalls {
  constructor() {
    this.created = [];
  }
  async create(params) {
    const sid = `CA_mock_${this.created.length + 1}`;
    this.created.push({ sid, ...params });
    return { sid };
  }
}

export class MockMessages {
  constructor() {
    this.sent = [];
  }
  async create(params) {
    const sid = `SM_mock_${this.sent.length + 1}`;
    this.sent.push({ sid, ...params });
    return { sid, channel: params.channel === 'whatsapp' ? 'whatsapp' : 'sms' };
  }
}
