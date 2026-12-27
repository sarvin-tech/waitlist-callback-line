// Turns a finished front-desk conversation into the email Sarvin receives.

export function hasSubstance(lead, transcript) {
  const callerTurns = transcript.filter((t) => t.who === 'caller').length;
  return Boolean(lead.name || lead.email || lead.need || lead.followup || lead.call) || callerTurns >= 2;
}

export function buildSummary({ desk, lead, transcript, callerPhone, channel, startedAt }) {
  const service = desk.services.find((s) => s.id === lead.service_id);
  const who = lead.name || 'Unknown caller';
  const what = service ? service.name : lead.need ? 'general enquiry' : 'no clear need';
  const next = nextStep(desk, lead, service);
  const hot = lead.followup && lead.followup.kind !== 'summary';
  const subject = `${hot ? 'Ready to buy' : 'New lead'}: ${who} - ${what}`;

  const rows = [
    ['Channel', channel === 'phone' ? 'Phone call' : 'Website chat'],
    ['Started', startedAt ?? ''],
    ['Name', lead.name],
    ['Email', lead.email],
    ['Phone', channel === 'phone' ? callerPhone || 'hidden' : ''],
    ['Company', lead.company],
    ['Country', lead.country],
    ['Need', lead.need],
    ['Service', service ? `${service.name} (${service.price})` : ''],
    ['Budget', lead.budget],
    ['Timeline', lead.timeline],
    ['Next step', next],
    ['Call request', lead.call ? `${lead.call.preferred_times}${lead.call.timezone ? ` (${lead.call.timezone})` : ''}${lead.call.reason ? ` - ${lead.call.reason}` : ''}` : ''],
    ['Notes', lead.notes],
    ['Outcome', lead.outcome],
  ].filter(([, v]) => v);

  const lines = transcript
    .filter((t) => t.who === 'caller' || t.who === 'agent')
    .map((t) => `${t.who === 'caller' ? 'Caller' : 'Assistant'}: ${t.text}`);

  const text = [
    `${who} - ${what}`,
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    'Transcript',
    '----------',
    ...lines,
  ].join('\n');

  return { subject, text, to: desk.summaryTo };
}

function nextStep(desk, lead, service) {
  const f = lead.followup;
  if (f?.kind === 'consultation') return `Send scope + payment link for the ${desk.consultation.name} (${desk.consultation.price})${f.topic ? `: ${f.topic}` : ''}`;
  if (f?.kind === 'service') {
    const s = desk.services.find((x) => x.id === f.service_id) ?? service;
    return `Send scope + payment link for ${s ? `${s.name} (${s.price})` : 'the service discussed'}${f.topic ? `: ${f.topic}` : ''}`;
  }
  if (f?.kind === 'summary') return 'Email a short written summary with prices';
  if (lead.call) return 'Confirm one of the requested call times by email';
  return lead.email ? 'Follow up by email' : 'No email left; nothing to send';
}
