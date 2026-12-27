import { systemPrompt } from './prompt.js';
import { toolDefinitions, ToolRunner } from './tools.js';

const MAX_TOOL_ROUNDS = 5;

// One live phone call. Receives Conversation Relay messages from the
// WebSocket (setup / prompt / interrupt / dtmf / error) and sends back
// streamed text tokens, or an "end" message to hand the call back to TwiML.
export class CallSession {
  constructor({ send, scheduler, dialer, messages, agentFactory, log = () => {}, transcript = null, silenceMs = 0, timers = { setTimeout, clearTimeout }, desk = null, channel = 'phone' }) {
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
    this.currentReply = ''; // text streamed in the round that is still running
    // Caller silence: Conversation Relay only reports speech, so a caller who
    // says nothing would otherwise leave the line open forever. 0 = off.
    this.silenceMs = silenceMs;
    this.timers = timers;
    this.silenceTimer = null;
    this.silenceCount = 0;
    // Front-desk flavour (src/frontdesk): different prompt, tools and an
    // emailed summary when the conversation ends. Null = booking line.
    this.desk = desk;
    this.channel = channel;
    this.lead = null;
    this.startedAt = new Date().toISOString();
    this.callerLang = null;
    this.langPending = true; // next token starts a new reply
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
        this.clearSilence();
        // With transcriptionLanguage="multi" each prompt carries the language
        // the caller spoke; the front desk answers in it (see speak()).
        if (msg.lang) this.callerLang = msg.lang;
        if (msg.last === false) return; // partial transcript; wait for the full turn
        return this.onUserText(msg.voicePrompt ?? '');
      case 'dtmf':
        this.clearSilence();
        return this.onUserText(`[caller pressed ${msg.digit}]`);
      case 'interrupt':
        this.clearSilence();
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
    if (this.desk) return this.onDeskSetup(msg, params);
    this.mode = params.mode === 'waitlist-offer' ? 'waitlist-offer' : 'inbound';
    this.offerId = params.offerId ?? null;
    this.offer = this.offerId ? this.dialer?.get(this.offerId) : null;
    // Inbound: the caller is "from". Outbound: the person we dialled is "to".
    // The TwiML can name the caller explicitly (a judge-triggered call is
    // outbound, so "from" is our own number there).
    this.callerPhone = params.caller || (this.mode === 'waitlist-offer' ? msg.to : msg.from);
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
    this.armSilence(params.greeting ?? '');
  }

  onDeskSetup(msg, params) {
    const d = this.desk;
    this.mode = d.mode;
    this.callerPhone = params.caller || msg.from || null;
    if (!this.callerPhone || /anonymous|restricted|unknown/i.test(this.callerPhone)) this.callerPhone = null;
    this.tools = d.tools();
    this.runner = d.runner(this, this.lead);
    this.lead = this.runner.lead;
    this.agent = this.agentFactory({ mode: d.mode, desk: d.desk, today: d.today });
    this.history = [{ role: 'system', content: d.prompt({ today: d.today(), callerPhone: this.callerPhone, channel: this.channel }) }];
    if (params.greeting) this.history.push({ role: 'assistant', content: params.greeting });
    this.record('agent', params.greeting ?? '(greeting)');
    this.armSilence(params.greeting ?? '');
  }

  // Front desk: email the lead summary once, when the conversation is over.
  async summarise() {
    if (!this.desk || !this.lead) return null;
    return this.desk.sendSummary({ lead: this.lead, transcript: this.transcript, callerPhone: this.callerPhone, channel: this.channel, startedAt: this.startedAt });
  }

  async onUserText(text) {
    if (this.ended || !this.agent) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.silenceCount = 0;
    // A new turn replaces any reply still being generated. Wait for the old
    // turn to unwind first: if it was in the middle of running tools, their
    // results must land in the history right after the model message that
    // asked for them, or chat APIs reject the next request.
    if (this.turn) {
      const old = this.turn;
      old.controller.abort();
      await old.done;
      if (this.ended) return;
    }
    this.record('caller', trimmed);
    this.history.push({ role: 'user', content: trimmed });
    // Front desk: rebuild the system prompt so it carries the details that
    // fit what the caller has said so far.
    if (this.desk) this.history[0].content = this.desk.prompt({ today: this.desk.today(), callerPhone: this.callerPhone, channel: this.channel, transcript: this.transcript, lead: this.lead });
    const controller = new AbortController();
    const done = this.runTurn(controller.signal).catch((err) => {
      if (controller.signal.aborted) return;
      this.log('turn failed', err.message);
      this.speak('Sorry, I had a problem on my side. Could you say that again?', true);
    });
    this.turn = { controller, done };
    await done;
    if (this.turn?.controller === controller) {
      this.turn = null;
      if (!controller.signal.aborted && !this.ended) this.armSilence(this.lastSpoken ?? '');
    }
  }

  async runTurn(signal) {
    let spokenRounds = 0;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      let spokenText = '';
      this.currentReply = '';
      const { content, toolCalls } = await this.agent.complete({
        messages: this.history,
        tools: this.tools,
        signal,
        onToken: (tok) => {
          if (signal.aborted) return;
          // Front desk: one reply per turn, plus one more only to recover
          // from a tool error; and never a run of dots.
          if (this.desk && (spokenRounds >= 2 || (/^\s*\.+\s*$/.test(tok) && /\.\.\.\s*$/.test(spokenText)))) return;
          spokenText += tok;
          this.currentReply = spokenText;
          this.speak(tok, false);
        },
      });
      if (signal.aborted) return;
      if (spokenText) {
        spokenRounds += 1;
        this.speak('', true);
        this.lastSpoken = spokenText;
      }
      this.currentReply = '';
      if (!content && !toolCalls.length) break;
      const reply = { role: 'assistant', content: content || null };
      if (toolCalls.length) {
        reply.tool_calls = toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
        }));
      }
      this.history.push(reply);
      if (content) this.record('agent', content);
      if (!toolCalls.length) break;

      let allQuietOk = true;
      for (const call of toolCalls) {
        const result = await this.runner.run(call.name, call.arguments);
        this.record('tool', `${call.name} ${JSON.stringify(call.arguments ?? {})} -> ${result.ok ? 'ok' : result.error}`);
        this.history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        if (!result.ok || !this.desk?.quietTools?.includes(call.name)) allQuietOk = false;
      }
      if (signal.aborted) return;
      // end_call / transfer: let the last words finish, then hand back to Twilio.
      if (this.pendingEnd) {
        this.finish();
        return;
      }
      // Front desk: the reply was already spoken and the tools only recorded
      // details, so there is nothing new to say. Skipping the extra model
      // round avoids saying things twice (and halves the tokens used).
      if (spokenText && allQuietOk) break;
    }
    if (this.pendingEnd) this.finish();
  }

  onInterrupt(msg) {
    const heard = `${msg.utteranceUntilInterrupt ?? ''} [interrupted by caller]`.trim();
    if (this.turn && this.currentReply) {
      // The reply was still streaming, so it is not in the history yet: the
      // aborted round drops it. Keep only the part the caller actually heard.
      this.turn.controller.abort();
      this.currentReply = '';
      this.history.push({ role: 'assistant', content: heard });
    } else {
      if (this.turn) this.turn.controller.abort();
      // Trim the last thing we "said" to what the caller actually heard, so
      // the model doesn't think the caller heard the whole reply. Only look
      // back to the caller's last message, never at older replies.
      for (let i = this.history.length - 1; i >= 0; i -= 1) {
        const m = this.history[i];
        if (m.role === 'user') break;
        if (m.role === 'assistant' && m.content) {
          m.content = heard;
          break;
        }
      }
    }
    this.record('event', `caller interrupted after "${msg.utteranceUntilInterrupt ?? ''}"`);
  }

  requestEnd(handoff) {
    this.pendingEnd = handoff;
  }

  // The caller hung up (WebSocket closed): stop generating and stop timers.
  close() {
    this.clearSilence();
    if (this.turn) this.turn.controller.abort();
    this.ended = true;
    return this.summarise();
  }

  armSilence(lastText) {
    this.clearSilence();
    if (!this.silenceMs || this.ended) return;
    // Rough time the text-to-speech needs to say our last words (~150 words a
    // minute), so the clock starts when the caller has actually heard them.
    const words = String(lastText).split(/\s+/).filter(Boolean).length;
    const delay = this.silenceMs + words * 400;
    this.silenceTimer = this.timers.setTimeout(() => this.onSilence(), delay);
    this.silenceTimer?.unref?.();
  }

  clearSilence() {
    if (this.silenceTimer) this.timers.clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  onSilence() {
    this.silenceTimer = null;
    if (this.ended || this.turn) return;
    this.silenceCount += 1;
    if (this.silenceCount === 1) {
      const nudge = this.desk
        ? this.desk.nudge
        : this.mode === 'waitlist-offer'
          ? `Are you still there? Would you like the ${this.offer?.spokenTime ?? 'open'} spot? Say yes or no, or press 1 for yes and 2 for no.`
          : 'Are you still there? I can book, move or cancel an appointment for you.';
      this.say(nudge);
      this.record('event', 'caller silent, nudged');
      this.armSilence(nudge);
      return;
    }
    // Second silence: say goodbye and hang up. For a waitlist offer this is a
    // call that ended without a yes, so the status callback moves the slot on.
    this.say(this.desk ? this.desk.goodbye : "I'll let you go for now. Call back any time. Goodbye.");
    this.record('event', 'caller silent twice, ending call');
    this.pendingEnd = { reasonCode: 'done', reason: 'caller silent' };
    this.finish();
  }

  // Speak a complete line that did not come from the model, and keep it in the
  // history so the model knows it was said.
  say(text) {
    this.speak(text, true);
    this.history.push({ role: 'assistant', content: text });
    this.record('agent', text);
  }

  finish() {
    if (this.ended) return;
    this.clearSilence();
    this.ended = true;
    this.send({ type: 'end', handoffData: JSON.stringify(this.pendingEnd ?? { reasonCode: 'done' }) });
    this.record('event', `call handed back: ${this.pendingEnd?.reasonCode ?? 'done'}`);
    this.summaryDone = this.summarise();
  }

  speak(token, last) {
    const msg = { type: 'text', token, last, interruptible: true, preemptible: true };
    // The language tag on a reply's first token sets the voice for that reply.
    if (this.desk?.multilingual && this.callerLang && token && this.langPending) msg.lang = this.callerLang;
    if (token) this.langPending = false;
    if (last) this.langPending = true;
    this.send(msg);
  }

  record(who, text) {
    this.transcript.push({ at: new Date().toISOString(), who, text });
  }
}
