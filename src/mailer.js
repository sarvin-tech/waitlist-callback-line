// Sends the summary emails. With RESEND_API_KEY set it uses the Resend HTTP
// API; otherwise messages are kept in memory (tests, local runs).
export function createMailer(mail, { fetchImpl = fetch, log = () => {} } = {}) {
  if (!mail.resendKey) return new MemoryMailer();
  return {
    mock: false,
    async send({ to, subject, text, replyTo }) {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${mail.resendKey}` },
        body: JSON.stringify({ from: mail.from, to: [to], subject, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        log('summary email failed', res.status, body.slice(0, 200));
        throw new Error(`email failed: ${res.status}`);
      }
      const json = await res.json().catch(() => ({}));
      return { id: json.id ?? null };
    },
  };
}

export class MemoryMailer {
  constructor() {
    this.mock = true;
    this.sent = [];
  }
  async send(msg) {
    this.sent.push(msg);
    return { id: `mail_${this.sent.length}` };
  }
}
