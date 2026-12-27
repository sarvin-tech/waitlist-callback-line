import { systemPrompt } from './prompt.js';
import { toolDefinitions, ToolRunner } from './tools.js';

const MAX_TOOL_ROUNDS = 5;

// One live phone call. Receives Conversation Relay messages from the
// WebSocket (setup / prompt / interrupt / dtmf / error) and sends back
// streamed text tokens, or an "end" message to hand the call back to TwiML.
export class CallSession {
  constructor({ send, scheduler, dialer, messages, agentFactory, log = () => {}, transcript = null }) {
    this.send = send;
    this.scheduler = scheduler;
    this.dialer = dialer;
    this.messagesApi = messages;
    this.agentFactory = agentFactory;
    this.log = log;
    this.transcript = transcript ?? [];
    this.history = [];
    this.turn = null; // { controller, done }
    this.pendingEnd = null;
    this.ended = false;
  }

  async handle(raw) {
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      this.log('ignoring non-JSON message');
      return;
    }
    switch (msg.type) {
      case 'setup':
        return this.onSetup(msg);
      case 'prompt':
        if (msg.last === false) return; // partial transcript; wait for the full turn
        return this.onUserText(msg.voicePrompt ?? '');
      case 'dtmf':
        return this.onUserText(`[caller pressed ${msg.digit}]`);
      case 'interrupt':
        return this.onInterrupt(msg);
      case 'error':
        this.log('relay error', msg.description);
        return;
      default:
        return;
    }
  }

  onSetup(msg) {
    const params = msg.customParameters ?? {};
    this.callSid = msg.callSid;
    this.mode = params.mode === 'waitlist-offer' ? 'waitlist-offer' : 'inbound';
    this.offerId = params.offerId ?? null;
    this.offer = this.offerId ? this.dialer?.get(this.offerId) : null;
    // Inbound: the caller is "from". Outbound: the person we dialled is "to".
    this.callerPhone = this.mode === 'waitlist-offer' ? msg.to : msg.from;
    if (!this.callerPhone || /anonymous|restricted|unknown/i.test(this.callerPhone)) this.callerPhone = null;

    this.tools = toolDefinitions({ mode: this.mode });
    this.runner = new ToolRunner({
      scheduler: this.scheduler,
      dialer: this.dialer,
      messages: this.messagesApi,
      session: this,
      log: this.log,
    });
    this.agent = this.agentFactory({ mode: this.mode, offer: this.offer, today: () => this.scheduler.today() });
    this.history = [
      {
        role: 'system',
        content: systemPrompt({
          business: this.scheduler.business,
          today: this.scheduler.today(),
          mode: this.mode,
          offer: this.offer,
          callerPhone: this.callerPhone,
        }),
      },
    ];
    if (params.greeting) this.history.push({ role: 'assistant', content: params.greeting });
    this.record('agent', params.greeting ?? '(greeting)');
  }

  async onUserText(text) {
    if (this.ended || !this.agent) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    // A new turn replaces any reply still being generated.
    if (this.turn) this.turn.controller.abort();
    this.record('caller', trimmed);
    this.history.push({ role: 'user', content: trimmed });
    const controller = new AbortController();
    const done = this.runTurn(controller.signal).catch((err) => {
      if (controller.signal.aborted) return;
      this.log('turn failed', err.message);
      this.speak('Sorry, I had a problem on my side. Could you say that again?', true);
    });
    this.turn = { controller, done };
    await done;
    if (this.turn?.controller === controller) this.turn = null;
  }

  async runTurn(signal) {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      let spokenText = '';
      const { content, toolCalls } = await this.agent.complete({
        messages: this.history,
        tools: this.tools,
        signal,
        onToken: (tok) => {
          if (signal.aborted) return;
          spokenText += tok;
          this.speak(tok, false);
        },
      });
      if (signal.aborted) return;
      if (spokenText) this.speak('', true);
      const assistant = { role: 'assistant', content: content || null };
      if (toolCalls.length) {
        assistant.tool_calls = toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
        }));
      }
      this.history.push(assistant);
      if (content) this.record('agent', content);
      if (!toolCalls.length) break;

      for (const call of toolCalls) {
        const result = await this.runner.run(call.name, call.arguments);
        this.record('tool', `${call.name} ${JSON.stringify(call.arguments ?? {})} -> ${result.ok ? 'ok' : result.error}`);
        this.history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
      if (signal.aborted) return;
      // end_call / transfer: let the last words finish, then hand back to Twilio.
      if (this.pendingEnd) {
        this.finish();
        return;
      }
    }
    if (this.pendingEnd) this.finish();
  }

  onInterrupt(msg) {
    if (this.turn) this.turn.controller.abort();
    // Trim the last thing we "said" to what the caller actually heard, so the
    // model doesn't think the caller heard the whole reply.
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const m = this.history[i];
      if (m.role === 'assistant' && m.content) {
        m.content = `${msg.utteranceUntilInterrupt ?? ''} [interrupted by caller]`.trim();
        break;
      }
    }
    this.record('event', `caller interrupted after "${msg.utteranceUntilInterrupt ?? ''}"`);
  }

  requestEnd(handoff) {
    this.pendingEnd = handoff;
  }

  finish() {
    if (this.ended) return;
    this.ended = true;
    this.send({ type: 'end', handoffData: JSON.stringify(this.pendingEnd ?? { reasonCode: 'done' }) });
    this.record('event', `call handed back: ${this.pendingEnd?.reasonCode ?? 'done'}`);
  }

  speak(token, last) {
    this.send({ type: 'text', token, last, interruptible: true, preemptible: true });
  }

  record(who, text) {
    this.transcript.push({ at: new Date().toISOString(), who, text });
  }
}
