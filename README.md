# Waitlist Callback Line

**A phone line for small appointment businesses that answers every call, books by voice, and turns each cancellation into a filled slot by phoning the waitlist on its own.**

Track 1, The Voice AI Agent · Twilio Voice AI Hackathon · MIT licence

| | |
|---|---|
| Demo video | **Demo video (YouTube link):** _coming soon_ |
| Call the line | _Phone number: added once the live Twilio number is connected_ |
| Try it from the browser | [waitlist-callback-line.onrender.com/demo](https://waitlist-callback-line.onrender.com/demo) (token in the Devpost testing instructions) |
| Health check | [/health](https://waitlist-callback-line.onrender.com/health) |

## The problem

A barber, salon, physio studio or repair shop runs on a calendar. The person who could answer the phone is usually busy with a customer, so calls go to voicemail. And when someone cancels, the slot usually stays empty, even though another customer asked for exactly that day last week. Ringing round a waitlist by hand is the first job that gets dropped on a busy day.

## What it does

**For callers**, the line works like a good front desk:

- **Book**: "Can I get a haircut Friday afternoon?" The agent checks the real calendar, offers up to three times, reads the chosen one back and books it under the caller's number.
- **Move or cancel**: found by caller ID, so only the person who booked can change it.
- **Join the waitlist** when a day is full.
- **Confirmation** by WhatsApp or SMS after every change.
- **Ask for a person**: the call is handed to the shop's phone (or the caller is told the shop will call back).
- **Talk over it**: interrupt at any time; the agent stops and continues from what the caller said.
- **Use the keypad** where speech is awkward: 1 = yes, 2 = no on waitlist calls.

**For the shop**, the part most booking bots skip:

1. A caller cancels or moves an appointment.
2. The line immediately calls the first waiting customer whose day, service and time window fit: _"Hi Sam, this is Northside Barbers. You are on our waitlist, and a haircut spot just opened on Tuesday, January 12 at 3 PM. Would you like it?"_
3. "Yes" books it and sends a confirmation. "No", no answer, busy or voicemail: the next person is called. People already asked about this slot are skipped.
4. Calls only go out inside the shop's daytime window (default 09:00 to 20:00 local time).

## Try it as a judge (no second phone needed)

Open **`/demo`**, enter your number and the demo token from the testing instructions, then choose:

- **Call me: booking line**: the line rings you. Book a haircut, move it, cancel it, ask for a person.
- **Call me: waitlist offer**: you play the waitlisted customer. A booking on the next open day is cancelled and the line calls you to offer that exact slot. Say yes (or press 1) to take it, no (or press 2) to pass.

Keep **`/dashboard?token=…`** open next to it to watch appointments, the waitlist, callbacks and live transcripts update every 3 seconds.

Demo calls are limited to one per number every 10 minutes and a daily total (`DEMO_DAILY_CALL_CAP`).

## How it works

```mermaid
flowchart LR
  caller((Caller)) -- phone call --> num[Twilio number]
  num -- "POST /voice/incoming" --> srv[Node.js server]
  srv -- "TwiML: Connect + ConversationRelay" --> num
  num <-- "WebSocket /relay: prompt, interrupt, dtmf / text tokens, end" --> sess[CallSession]
  sess <-- "streamed tokens + tool calls" --> llm[Chat model with tools]
  sess --> tools[ToolRunner]
  tools --> sched[(Scheduler: calendar + waitlist)]
  tools -- confirmation --> msg[Twilio Messaging: WhatsApp / SMS]
  sched -- slotFreed --> dial[WaitlistDialer]
  dial -- "REST: calls.create + answering machine detection" --> out[Outbound Twilio call]
  out -- "POST /voice/outbound" --> srv
  out -- "POST /voice/status" --> dial
  out --> wl((Waitlisted customer))
```

1. Twilio asks `/voice/incoming` what to do; the server answers with `<Connect><ConversationRelay>`: greeting, `interruptible="any"`, backchannel filtering, keypad input and speech hints with the shop's staff and service names.
2. Conversation Relay opens the WebSocket (signature checked) and sends `setup`. The session builds the system prompt (today's date in the shop's timezone, hours, services, staff, voice rules) and picks a tool set: the inbound booking line, or the much smaller waitlist-offer set.
3. Each final `prompt` or `dtmf` becomes a turn. The model's tokens are streamed straight back as `text` messages, so speech starts before the reply is finished.
4. The model acts only through tools: `find_open_slots`, `book_appointment`, `list_my_appointments`, `cancel_appointment`, `reschedule_appointment`, `join_waitlist`, `transfer_to_human`, `end_call` (and `accept_offer` / `decline_offer` on waitlist calls). The scheduler checks opening hours, conflicts, service length, staff skills, past times and the booking horizon, and returns errors the agent can say out loud.
5. A cancellation emits `slotFreed`; the dialer places the outbound call and follows it through Twilio status callbacks.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Twilio products used, and why

| Product | What it does here | Why |
|---|---|---|
| **Conversation Relay** (Programmable Voice) | The live conversation on both inbound and waitlist calls: speech-to-text, text-to-speech, turn-taking, interruptions, keypad input over one WebSocket | Lets the server work in text and stream replies token by token, while Twilio handles the audio and turn-taking |
| **Programmable Voice REST API** | Places the outbound waitlist calls (and judge demo calls) with answering machine detection, then reports the result through status callbacks | Voicemail gets a short message instead of a conversation; no-answer, busy or a hang-up without a yes passes the slot to the next person |
| **TwiML + `<Connect action>`** | Hands the call back after the agent finishes: dial the shop for a person, or hang up | A clean live-agent handoff without keeping the WebSocket open |
| **Messaging (WhatsApp / SMS)** | Confirms every booking, change and cancellation | The caller has the time in writing; WhatsApp when a sender is configured, SMS otherwise |
| **Request validation** (`X-Twilio-Signature`) | Every webhook and the WebSocket upgrade are verified | Nobody else can drive the calendar or impersonate Twilio |

### Real-time details

- **Streaming**: model tokens go to Conversation Relay as they arrive (`last: false`), then `last: true`.
- **Barge-in**: on `interrupt` the running generation is aborted and the history keeps only the words the caller actually heard (`utteranceUntilInterrupt`), so the next reply doesn't repeat itself or assume the caller heard everything. If the caller speaks while a tool is running, the tool finishes and its result stays next to its request before the new turn starts.
- **Silence**: Conversation Relay reports speech, not silence, so the session runs its own timer: one "Are you still there?", then a polite goodbye (`SILENCE_TIMEOUT_MS`).
- **Rate limits**: `LLM_MODEL` can list several models; a 429 from one moves the turn to the next, so a free tier's per-minute cap doesn't drop a caller mid-call.
- **Errors**: a failed model call is spoken as a short apology, never dead air.

## Run it locally (no Twilio account, no API key)

Requires Node.js 20 or newer.

```bash
npm install
npm test                 # 37 tests, node:test
npm run simulate         # cancel -> waitlist callback over a real WebSocket
npm run simulate -- --interactive   # you type as the caller
```

The simulator starts the server, plays the part of Conversation Relay over a WebSocket, and uses a built-in rule-based agent (`LLM_PROVIDER=scripted`) that speaks the same tool protocol, so the whole pipeline runs offline and in CI.

## Run it on a real phone number

1. Copy `.env.example` to `.env` and fill in the Twilio values, `PUBLIC_URL` (an https address Twilio can reach) and the model settings (`LLM_PROVIDER=openai-compatible`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`; any chat-completions endpoint with tool calling works).
2. `node --env-file=.env src/server.js`
3. In the Twilio Console, set the number's **A call comes in** webhook to `POST {PUBLIC_URL}/voice/incoming`.
4. Call the number.

Conversation Relay needs an upgraded Twilio account (trial accounts can't use it).

### Model

Any OpenAI-style chat-completions endpoint with tool calling. Tested with Groq:

```
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_MODEL=openai/gpt-oss-120b,qwen/qwen3.8-27b,openai/gpt-oss-20b
```

### Deploy (Render)

`render.yaml` describes one free Node web service (WebSockets supported). Create a Blueprint from the repo, fill the secret env vars, set `PUBLIC_URL` to the service URL and check `GET /health`.

Free instances sleep after about 15 idle minutes and take longer to wake than Twilio waits for a webhook. The `keep demo awake` workflow pings `/health` every 5 minutes (set the repo variable `HEALTH_URL` for another host).

### Endpoints

| Route | Who calls it | Purpose |
|---|---|---|
| `POST /voice/incoming` | Twilio | TwiML that connects the call to Conversation Relay |
| `WS /relay` | Conversation Relay | the live conversation |
| `POST /voice/outbound?offer=` | Twilio | TwiML for a waitlist call (answering-machine aware) |
| `POST /voice/status?offer=` | Twilio | call ended: pass the slot to the next person if needed |
| `POST /voice/after` | Twilio | after the agent hands back: dial the shop or hang up |
| `GET /demo` | judges | page to trigger either demo call |
| `POST /demo/call-me` | judges | `{token, to}`: the booking line calls you |
| `POST /demo/waitlist-call` | judges | `{token, to, name}`: you get a waitlist offer call |
| `GET /dashboard?token=` | you | live appointments, waitlist, callbacks, transcripts |

## Configure a business

Copy `data/business.example.json` (services, durations, prices, staff and what each does, opening hours, timezone, outbound call window, policies) and point `BUSINESS_FILE` at it.

## Project layout

```
src/
  server.js          HTTP + WebSocket server, TwiML routes, demo page, dashboard
  session.js         one live call: relay messages, streaming, interruptions, silence, tool loop
  tools.js           tool schemas + execution against the scheduler
  scheduler.js       calendar, availability, bookings, waitlist
  waitlistDialer.js  outbound offers, next-in-line logic, call window
  prompt.js          system prompt with voice rules and business facts
  llm/               streaming chat-completions client (with rate-limit fallback) + offline scripted agent
  twilio/clients.js  Twilio REST wrappers (and in-memory fakes for tests)
scripts/simulate-call.js
test/                node:test suites
docs/ARCHITECTURE.md
```

## Limits

- Storage is in memory: a restart clears bookings. Fine for a demo; a real shop would plug in a database or its existing calendar.
- One business per server.
- English prompts and voice by default (`VOICE_LANGUAGE` changes the voice language).

## Licence

MIT, see [LICENSE](LICENSE).
