# Architecture

```mermaid
flowchart LR
  caller((Caller phone)) -- PSTN --> num[Twilio number]
  num -- "POST /voice/incoming" --> srv[Node server]
  srv -- "TwiML Connect + ConversationRelay" --> num
  num <-- "WebSocket /relay (JSON)" --> sess[CallSession]
  sess <-- "streamed tokens + tool calls" --> llm[Chat model with tools]
  sess --> tools[ToolRunner]
  tools --> sched[(Scheduler: calendar + waitlist)]
  tools -- confirmation --> msg[Twilio Messaging: WhatsApp / SMS]
  sched -- slotFreed --> dial[WaitlistDialer]
  dial -- "calls.create" --> out[Twilio outbound call]
  out -- "POST /voice/outbound" --> srv
  out -- "POST /voice/status" --> dial
  out --> wl((Waitlisted customer))
```

## Live call loop

1. Twilio requests `/voice/incoming`; the server answers with `<Connect><ConversationRelay>` (greeting, `interruptible="any"`, `ignoreBackchannel`, DTMF on) and a `<Parameter>` for the call mode.
2. Conversation Relay opens `wss://…/relay` (signature checked) and sends `setup`. The session builds the system prompt (today's date in the shop's timezone, hours, services, staff, voice rules) and picks the tool set (inbound line or waitlist offer).
3. Each final `prompt` (caller finished speaking) or `dtmf` becomes a user turn. The model streams text; every token is forwarded at once as `{type:"text", token, last:false}` so speech starts before the reply is finished, then `last:true`.
4. Tool calls run against the scheduler; results go back to the model as tool messages; the loop repeats (max 5 rounds per turn).
5. `interrupt`: the running generation is aborted and the history keeps only `utteranceUntilInterrupt`, so the model knows what the caller actually heard. A reply that was still streaming is recorded as the heard part; a finished reply is trimmed; older replies are never touched. A new prompt that arrives while tools run waits for them, so every tool result stays right after the assistant message that asked for it.
6. Silence: Conversation Relay only reports speech, so the session arms a timer after each reply (`SILENCE_TIMEOUT_MS` plus roughly the time needed to say the reply). First silence: a short nudge; second: a goodbye and `end`.
7. `end_call` / `transfer_to_human` send `{type:"end", handoffData}`; Twilio calls `/voice/after`, which dials the shop or hangs up.

## Waitlist callback

- `Scheduler.cancel()` and `reschedule()` emit `slotFreed {start, staffId, serviceId, minutes}`.
- `WaitlistDialer` checks the slot is still free and that local time is inside the outbound window, picks the first matching entry (same date, a service that barber offers, optional earliest/latest), and places a call whose TwiML URL carries the offer id.
- `/voice/outbound` sends voicemail a short message; a person gets a Conversation Relay session in `waitlist-offer` mode with only `accept_offer`, `decline_offer`, `transfer_to_human`, `end_call`.
- `accept_offer` books with the waitlisted person's number and sends a confirmation. `decline_offer` or a status callback of `no-answer` / `busy` / `failed` / `completed` without a yes moves to the next person; people already asked for this slot are skipped.

## Safety and correctness choices

- The model never invents availability: booking tools validate hours, conflicts, past times and the booking horizon, and return structured errors the model reads aloud.
- Appointments are tied to caller ID; a caller can only change bookings made from that number.
- Times are stored as wall-clock strings in the shop's timezone, so there is no UTC/DST conversion in slot math.
- Twilio signatures are validated on every webhook and the WebSocket upgrade. Secrets come only from environment variables.
- The demo triggers and dashboard need a token; the dashboard masks phone numbers; demo calls are limited to one per number per 10 minutes and a daily total.
- A judge-triggered call is outbound, so the TwiML names the real caller (`To`) in a `<Parameter>`; otherwise bookings would be tied to the shop's own number.
- The waitlist demo (`/demo/waitlist-call`) offers the slot only to the judge who asked, at any hour, and never passes a "no" on to other people.
- Outbound calls only inside the configured local window.

## Testing

`npm test` runs 37 tests with a fixed clock and in-memory Twilio fakes: scheduling rules, waitlist ordering and fallbacks, full spoken booking, waitlist, cancel-ownership, interruption (finished and still-streaming replies), barge-in during tool calls, caller silence, keypad answers, live-agent handoff, streaming tool calls from a fake chat-completions endpoint, TwiML output, signature rejection, the demo triggers and daily cap, and an end-to-end run over a real WebSocket including the status callback and answering-machine branch.
