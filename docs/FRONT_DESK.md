# ASAMENTIS front desk

A second mode of the same server (`APP_MODE=front-desk`). It answers the phone,
or a chat on the website, as **Sarvin's assistant at ASAMENTIS**: it finds out what
the caller needs, explains the matching fixed-price service, handles objections,
collects name, email and company, and closes on a written next step. When the
conversation ends, Sarvin gets a short written brief by email.

The booking-line demo is unchanged and stays the default (`APP_MODE` unset).

## What it does

- **Qualifies first, then sells**: one or two questions, then the one service that fits,
  with its fixed price from `data/asamentis.json`. It never invents prices, discounts or timelines.
- **Objections**: price (smaller first step, consultation fee credited), "send me info",
  "is this legit".
- **Written by default**: offers the scope and payment link for the service, or a paid written
  consultation, instead of a meeting. If the caller insists on speaking to Sarvin, it offers a
  written reply first, then takes two or three preferred times for a short scheduled call.
  It never says Sarvin is free right now.
- **Honest**: it does not bring up that it is automated, but never claims to be a person,
  never uses a human name, and says plainly that it is an automated assistant when sincerely asked.
- **Private**: never shares how it is built, Sarvin's personal details, other clients or their prices.
- **Languages**: answers in the caller's language (English, Turkish, Arabic, German) and
  switches when they do. On the phone, `STT_LANGUAGE=multi` detects the language per turn and
  each reply is spoken with that language's voice (`DESK_LANGUAGES`).
- **Guards**: an email is saved only if the caller actually said or typed it; a name only if
  the caller said it. Follow-ups need an email first.
- **Brief for Sarvin**: subject line marks "Ready to buy" when the caller agreed to a paid next
  step; the body has the lead, the next step, any call request, and the transcript. Reply-To is
  the caller's email.

## Try it

```bash
npm test                                  # includes test/frontdesk.test.js
APP_MODE=front-desk node src/server.js    # then open http://localhost:8080/demo
```

`/demo` is a chat page (type, or press Talk to speak in Chrome/Edge; replies can be read out).
It runs the same session, prompt and tools as a phone call. With `LLM_PROVIDER=scripted`
a simple rule-based agent runs it offline; set `LLM_PROVIDER=openai-compatible` with
`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` for real conversations.

The chat keeps its state in the browser, so it also runs as a serverless function:
`api/index.js` + `vercel.json`. Phone calls need the long-running server (`node src/server.js`)
because Conversation Relay holds a WebSocket open.

## Settings

| Variable | Purpose |
|---|---|
| `APP_MODE=front-desk` | Turn the mode on |
| `DESK_FILE` | Services, prices and wording (default `data/asamentis.json`) |
| `SUMMARY_EMAIL_TO` | Where briefs go (default: `summaryTo` in the desk file) |
| `RESEND_API_KEY`, `SUMMARY_EMAIL_FROM` | Send briefs by email (kept in memory when unset) |
| `CHAT_TOKEN` | Optional: `/demo?token=...` required |
| `CHAT_DAILY_TURN_CAP` | Chat turns per instance per day (default 400) |
| `LLM_REASONING_EFFORT` | `low` keeps thinking models fast |
| `LLM_MAX_TOKENS` | Cap on reply length (300 is plenty for speech) |
| `LLM_FALLBACK_*`, `LLM_FALLBACK2_*` | Second and third providers (base URL, key, models), used in order when one is rate limited or down |
| `STT_LANGUAGE`, `DESK_LANGUAGES` | Phone language detection and extra reply voices |
| `TTS_PROVIDER`, `TTS_VOICE` | Phone voice |

## Conversation self-test

`scripts/selftest-front-desk.js` runs five callers (busy clinic manager, skeptical accountant,
price haggler, interrupter, a caller who switches Turkish → English → Arabic) and scores each
conversation: reply length, repeated or canned phrasing, language match, honesty when asked
whether it is automated, and whether it closed on a written next step with a confirmed email.

```bash
# callers played by a model (SIM_BASE_URL, SIM_API_KEY, SIM_MODEL), agent run locally
node scripts/selftest-front-desk.js
# fixed caller lines against a deployed /demo, paced like real speech
SELFTEST_URL=https://<host> SELFTEST_TOKEN=<chat token> SELFTEST_SCRIPTED=1 SELFTEST_PAUSE_MS=8000 \
  node scripts/selftest-front-desk.js
```

## Going live on the phone

1. A voice-enabled number (Twilio, upgraded account) pointing its voice webhook to
   `POST https://<server>/voice/incoming`.
2. Run `node src/server.js` with `APP_MODE=front-desk`, `PUBLIC_URL`, `TWILIO_ACCOUNT_SID`,
   `TWILIO_AUTH_TOKEN`, the model settings and the email settings.
3. Optional: `STT_LANGUAGE=multi` and `DESK_LANGUAGES=tr-TR,ar-AE,de-DE`.

## Next stages

- Remember callers across calls by phone number and pick up where they left off.
- After the call, send the caller the exact offer with a payment / next-step link by email or
  WhatsApp, and one polite reminder later.
