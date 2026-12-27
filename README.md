# Waitlist Callback Line (working title)

A phone line for small appointment businesses (barbers, salons, studios, repair shops) that answers every call, books, moves and cancels appointments in a natural conversation, and does one thing most booking bots don't: **when someone cancels, it immediately phones the next person on the waitlist and offers them the freed slot.** If they say no, or don't pick up, it calls the next person. A cancellation becomes a filled chair instead of lost income.

Built on **Twilio Conversation Relay** (speech-to-text, text-to-speech and turn-taking on a live call) with a tool-calling language model behind it.

> Track: **Track 1 – The Voice AI Agent** (Twilio Voice AI Hackathon)

## What a caller can do

- **Book**: "Can I get a haircut Friday afternoon?" → the agent checks the real calendar, offers up to three times, reads the chosen one back, and books it under the caller's number.
- **Move or cancel**: found by caller ID, so only the person who booked can change it.
- **Join the waitlist** when a day is full.
- **Get a confirmation** by WhatsApp (or SMS) after every change.
- **Ask for a person**: the call is handed to the shop's phone (or told the shop will call back).
- **Interrupt** at any time; the agent stops talking and continues from what the caller said.
- **Use the keypad** where speech is awkward: 1 = yes, 2 = no on waitlist calls.

## The waitlist callback

1. A caller cancels (or moves) an appointment.
2. The scheduler emits `slotFreed`.
3. The dialer finds the first waiting person whose day, service and time window fit, and places an outbound Twilio call.
4. Answering machines get a short message; humans get the agent: "Hi Sam, a haircut spot just opened Tuesday at 3 PM. Would you like it?"
5. "Yes" → booked + confirmation message. "No", no answer, busy → the next person is called. Calls only go out inside the shop's outbound call window (default 09:00–20:00 local).

## Run it locally (no Twilio account, no API key)

```bash
npm install
npm test                 # 28 tests
npm run simulate         # plays a cancel -> waitlist callback over a real WebSocket
npm run simulate -- --interactive   # you type as the caller
```

The simulator starts the server, acts as Conversation Relay over a WebSocket, and uses a built-in rule-based agent (`LLM_PROVIDER=scripted`) so the full pipeline runs offline.

## Run it on a real phone number

1. Copy `.env.example` to `.env` and fill in the Twilio values, `PUBLIC_URL` (an https address Twilio can reach), and the model settings (`LLM_PROVIDER=openai-compatible`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`; any chat-completions endpoint with tool calling works).
2. `node --env-file=.env src/server.js`
3. In the Twilio Console, set the phone number's **A call comes in** webhook to `POST {PUBLIC_URL}/voice/incoming`.
4. Call the number.

Conversation Relay needs an upgraded Twilio account (not a trial). Hackathon entrants can request a promo code for this.

### Free model option

Any OpenAI-style endpoint works. Tested with Groq's free tier:

```
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_MODEL=openai/gpt-oss-120b,qwen/qwen3.8-27b,openai/gpt-oss-20b
```

`LLM_MODEL` can list several models. If one answers with a rate limit (429), the next one takes the turn, so a free tier's per-minute token cap doesn't drop the caller mid-call.

### Deploy for free (Render)

The repo ships a `render.yaml` blueprint for one free Node web service (WebSockets supported). Create a Blueprint from the repo, fill the secret env vars, set `PUBLIC_URL` to the service URL, and check `GET /health`.

Free instances sleep after about 15 minutes without traffic and take up to a minute to wake, longer than Twilio waits for a webhook. Before a demo, open `/health` once, or point a free uptime pinger at it.

### Endpoints

| Route | Who calls it | Purpose |
|---|---|---|
| `POST /voice/incoming` | Twilio | TwiML that connects the call to Conversation Relay |
| `WS /relay` | Twilio Conversation Relay | live conversation (setup, prompt, interrupt, dtmf ↔ text, end) |
| `POST /voice/outbound?offer=` | Twilio | TwiML for a waitlist callback (answering-machine aware) |
| `POST /voice/status?offer=` | Twilio | call ended → pass the slot to the next person if needed |
| `POST /voice/after` | Twilio | after the agent hands back: dial the shop or hang up |
| `POST /demo/call-me` | judges | `{token, to}` → the line calls you (rate limited) |
| `GET /dashboard?token=` | you | live appointments, waitlist, callbacks and transcripts |

All `/voice/*` requests and the WebSocket upgrade are checked against the `X-Twilio-Signature` header.

## Configure a business

Edit a copy of `data/business.example.json` (services, durations, prices, staff and what each does, opening hours, timezone, outbound call window, policies) and point `BUSINESS_FILE` at it.

## Project layout

```
src/
  server.js          HTTP + WebSocket server, TwiML routes, dashboard
  session.js         one live call: relay messages, streaming, interruptions, tool loop
  tools.js           tool schemas + execution against the scheduler
  scheduler.js       calendar, availability, bookings, waitlist
  waitlistDialer.js  outbound offers, next-in-line logic, call window
  prompt.js          system prompt with voice rules and business facts
  llm/               streaming chat-completions client + offline scripted agent
  twilio/clients.js  Twilio REST wrappers (and in-memory fakes for tests)
scripts/simulate-call.js
test/                node:test suites
docs/ARCHITECTURE.md
```

## Limits (honest list)

- Storage is in memory: restarting the server clears bookings. Fine for a demo; a real shop would plug in a database or its existing calendar.
- One business per server.
- English voice by default (`VOICE_LANGUAGE` can change it; the prompts are English).

## License

MIT, see [LICENSE](LICENSE).
