# Voice agent demo

Restaurants miss calls during service, and every missed call is often a lost booking. This is a phone agent that answers in French, checks availability, takes, changes or cancels a reservation, and hands the call to a human when it cannot help.

> **Demo recording:** _to be added_ (a short screen and audio capture of a real call).
> Without a phone line, `npm run simulate` runs the same agent in the terminal.

This repository is extracted from the phone agent I built for BurstFlow, a restaurant software company I co-founded. Customer data, production storage and the SMS provider were removed. The restaurant in `restaurants/demo_bistro.json` is fictional, and reservations live in memory.

## How a call flows

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as Twilio
    participant S as Node server
    participant D as Deepgram
    participant L as Claude
    participant V as Cartesia

    C->>T: calls the restaurant number
    T->>S: POST /webhook/incoming-call
    S-->>T: TwiML <Connect><Stream>
    T->>S: WebSocket /agent/stream (mulaw 8 kHz)
    loop each turn
        S->>D: caller audio, streamed
        D-->>S: final transcript
        S->>L: history + restaurant prompt + tools
        L-->>S: streamed text, tool calls
        S->>S: run tools (availability, booking...)
        S->>V: first sentence as soon as it is complete
        V-->>S: audio chunks
        S-->>T: audio back to the caller
    end
```

## What the agent can do

The model works through eight tools defined in [`src/agent/tools.js`](src/agent/tools.js):

| Tool | Purpose |
|---|---|
| `check_availability` | Counts bookings on a slot and returns four nearby alternatives (±30 and ±60 min) |
| `get_customer_reservations` | Finds upcoming bookings for a phone number, to avoid duplicates |
| `create_reservation` | Saves a booking after the caller confirmed the recap |
| `modify_reservation` | Changes date, time or party size |
| `cancel_reservation` | Cancels by id, or by name and phone |
| `send_confirmation_sms` | Confirmation message (printed to the console in this demo) |
| `transfer_to_human` | Forwards the live call to a staff number |
| `end_call` | Hangs up after the goodbye |

A returning caller is recognized by phone number before the greeting, so the agent can skip asking for the name.

## Stack

Node.js 18+, Express, `ws`, Twilio Media Streams, Deepgram Nova-2 (streaming STT), Anthropic SDK (Claude with tool use), Cartesia or ElevenLabs (streaming TTS).

## Technical choices

- **Streaming end to end.** Audio goes to Deepgram as it arrives, Claude's answer is streamed, and speech synthesis starts on the first complete sentence instead of the full reply. On a phone line, silence feels like a dropped call.
- **Short filler while the model thinks.** A neutral word ("Un instant...") plays during the model call, so the caller hears something right away.
- **Barge-in.** An energy-based voice activity detector watches the caller's audio while the agent speaks. If the caller talks, synthesis stops. A guard window at the start of each reply avoids cutting the agent off on echo or line noise.
- **Endpointing tuned for French on the phone.** Deepgram ends an utterance after 300 ms of silence and confirms it after 800 ms. Shorter values cut people off mid-number.
- **Tools instead of free-form answers.** A booking only exists if `create_reservation` ran, and the prompt requires `check_availability` and an explicit confirmation first. The model cannot invent a reservation id.
- **Phone numbers parsed in code, not by the model.** Callers dictate numbers in words ("zéro six douze trente-quatre..."). `normalizePhone` converts French number words, including "soixante-dix" and "quatre-vingt-dix", to E.164, and the booking is refused if the result is not a valid 10-digit number.
- **A prompt written for speech.** No lists, no markdown, numbers in words, one question at a time, at most two short sentences per reply.
- **Safety limits.** After 20 turns the call is transferred, after 30 s of silence it ends, and every Twilio webhook is checked against its signature.

## Run locally

Text simulation, only an Anthropic key needed:

```bash
git clone https://github.com/romainvicarini/voice-agent-demo.git && cd voice-agent-demo
npm install
cp .env.example .env          # set ANTHROPIC_API_KEY
npm run simulate
```

Unit tests, no key needed: `npm test`.

Real phone calls need a Twilio number, Deepgram and Cartesia keys, and a public HTTPS URL:

```bash
npm start                     # port 3000
ngrok http 3000               # in another terminal
```

In the Twilio console, set the number's voice webhook to `https://<your-ngrok-host>/webhook/incoming-call` (POST). Twilio opens the WebSocket itself from the returned TwiML. The included `railway.json` deploys the same server on Railway.

## Project layout

```
src/
  index.js                 HTTP server + WebSocket upgrade on /agent/stream
  routes/webhook.js        Twilio signature check, TwiML for the media stream
  agent/pipeline.js        call state machine: listening, processing, speaking
  agent/stt.js             Deepgram streaming client
  agent/vad.js             voice activity detection and barge-in
  agent/llm.js             system prompt and the tool-use loop
  agent/tools.js           tool definitions, booking logic, phone parsing
  agent/tts.js             Cartesia and ElevenLabs streaming
  services/store.js        in-memory reservations and call log
restaurants/               restaurant profiles injected into the prompt
scripts/simulate.js        terminal conversation with the same agent
test/                      unit tests for tools and phone parsing
```

## Known limits

- Reservations are kept in memory and lost on restart. The production version uses a database.
- Availability is a simple count of bookings per slot (`MAX_TABLES_PER_SLOT`), not table sizes or a floor plan.
- French only, and the phone parser only handles French numbers.
- The simulator uses the same model and tools but skips speech, so it does not show latency or transcription errors.
- The voice activity detector is energy-based. Very noisy lines can still trigger false interruptions.
- While preparing this repository, neither the text simulator nor the phone path was run end to end with live keys. The unit tests and an offline server check (health, TwiML, signature rejection) pass.

## Next

- Measure turn latency (end of caller speech to first agent audio) and log it per call.
- Make the LLM provider swappable, as in [Parlo](https://github.com/romainvicarini/parlo), to compare models on the same scripted calls.
- Replay recorded test calls to check prompt changes before deploying.

## License

[MIT](LICENSE)
