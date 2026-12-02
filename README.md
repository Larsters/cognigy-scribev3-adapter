# cognigy-scribev3-adapter

Use **ElevenLabs Scribe v3 Live with turn prediction** as the speech-to-text engine in a
**Cognigy.AI Voice Gateway** bot.

Cognigy's built-in ElevenLabs STT can't do this: it has no model choice and only offers
`manual` or `vad` as the commit strategy. This small Node service fills that gap. Cognigy Voice
Gateway (VG) uses it as a **custom speech provider**, and it connects to ElevenLabs with
`model_id=scribe_v3_live` and `commit_strategy=turn_prediction`.

```
Caller ─ phone ─ Cognigy VG ──wss (Bearer secret)──▶ adapter ──wss (xi-api-key)──▶ ElevenLabs Scribe v3 Live
                          ◀── final transcript ──           ◀── partials / commit (turn prediction) ──
```

- Zero dependencies. You need Node ≥ 22.9, plus `cloudflared` if you want a quick public URL.
- It has a live view in the browser (localhost only) that shows partial transcripts, the end-of-turn probability and each commit as they happen.
- It has been tested on a real phone call through Cognigy VG.

## Quick start

```bash
git clone https://github.com/Larsters/cognigy-scribev3-adapter.git
cd cognigy-scribev3-adapter
npm run setup          # creates .env and a random ADAPTER_SECRET
# put your ElevenLabs key into .env:  ELEVENLABS_API_KEY=...
npm start              # adapter on :8090, live view at http://localhost:8090/
```

In a second terminal, make the adapter reachable from Cognigy:

```bash
npm run tunnel         # prints https://<random>.trycloudflare.com
```

Your STT URL for Cognigy is `wss://<random>.trycloudflare.com/`. To print the secret, run `npm run secret`.

> A quick tunnel is fine for testing. Its URL changes on every restart and it expires after a
> few hours. Caller audio passes through your machine. For anything longer-lived, host the
> adapter properly (see [Hosting](#hosting)).

## Connect it to Cognigy (3 steps)

Step-by-step walkthrough and troubleshooting: [docs/cognigy-setup.md](docs/cognigy-setup.md).

**1. Create the speech provider.** Go to *Voice Providers → Speech Providers → New*:

| Field | Value |
|---|---|
| Provider | **Custom** |
| Name | `scribe-v3-live` ← this becomes the **label** |
| Credentials | new credential containing the `ADAPTER_SECRET` |
| Vendor Name | `Elevenlabs` ← this becomes the vendor **`custom:Elevenlabs`** |
| Use this provider for | **STT only** |
| Custom STT URL | `wss://<your tunnel or host>/` |

**2. Point the flow's recognizer at it** with a **Code node** placed after your Set Session Config node:

```js
api.output(null, {
  _cognigy: { _voiceGateway2: { json: { voiceGateway2Config: {
    recognizer: { vendor: "custom:Elevenlabs", label: "scribe-v3-live", language: "en-US" }
  } } } }
});
```

Keep the **Set Session Config STT on a built-in vendor that works** (e.g. Microsoft). Don't type
the custom provider into its STT field: VG applies that setting first and hangs up on an unknown
vendor before the Code node's setting arrives.

**3. Call the bot.** Watch http://localhost:8090/. Each time the bot listens, a card appears and
fills with the live transcript, then turns green with the final text that was sent to Cognigy.

## Testing turn prediction

By default ElevenLabs also commits after **1.5 s of silence**, whatever turn prediction thinks.
To see pure turn prediction, raise that fallback with a query parameter on the provider URL:

```
wss://<host>/?vad_silence_threshold_secs=3
```

Then say something hesitant, e.g. *"So what happened is, uh… my dog died… and that's it."* A real call gave:

| Spoken | End-of-turn probability | Result |
|---|---|---|
| "uh, well, so what happened is, uh, that, uh…" | 0 – 0.02 | keeps listening |
| "…my dog died." | 0.45 | full stop, but **no cut-off** |
| "…and that's it." | 0.88 → 0.94 | **commit** ~0.5 s after the last word |

To compare with a plain silence timer, use `?commit_strategy=vad&vad_silence_threshold_secs=0.8`.
More detail and measurements: [docs/turn-prediction.md](docs/turn-prediction.md).

### Without Cognigy

`tools/fake-vg.js` behaves like VG: it sends the start message, streams 8 kHz audio in real time,
then sends stop.

```bash
npm run test-audio                       # macOS: generates test-audio/clean.raw + hesitant.raw
npm test -- test-audio/hesitant.raw      # against ws://localhost:8090/
npm test -- my.raw "ws://localhost:8090/?commit_strategy=vad" 4
```

Your own audio: `ffmpeg -i in.mp3 -ac 1 -ar 8000 -f s16le my.raw`.

## Configuration

`.env` (see `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `ELEVENLABS_API_KEY` | required | ElevenLabs key with Scribe v3 Live access |
| `ADAPTER_SECRET` | required | Shared secret; Cognigy sends it as `Authorization: Bearer …` |
| `EL_HOST` | `api.elevenlabs.io` | `api.eu.residency.elevenlabs.io` for EU data residency (needs an EU-workspace key) |
| `EL_MODEL` | `scribe_v3_live` | |
| `EL_COMMIT` | `turn_prediction` | `vad` or `manual` |
| `ADAPTER_PORT` | `8090` | |
| `LOG_TEXT` | off | `1` also logs transcripts and turn probability to the terminal |

**Per-call overrides.** Put these on the provider URL query or in the recognizer's
`customOptions.options`: `model_id`, `commit_strategy`, `language_code`, `vad_threshold`,
`vad_silence_threshold_secs`, `min_speech_duration_ms`, `min_silence_duration_ms`, `keyterms`,
`no_verbatim`, `include_timestamps`, `enable_logging`, `filter_background_audio`,
`secondary_languages`, `multilang_mode`, `keepalive_interval_ms`. The language defaults to the VG
recognizer language (`en-US` → `en`). The audio format follows VG's sample rate (`pcm_8000` on phone calls).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Call drops ~0.5 s after start, **nothing in the adapter log** | VG can't resolve the provider. Check vendor = `custom:<Vendor Name>` (case-sensitive) and label = provider **Name**. Also make sure the Set Session Config STT isn't set to the custom provider. |
| `rejected connection (bad or missing Bearer secret)` | The credential in Cognigy doesn't match `ADAPTER_SECRET` |
| `auth_error` from ElevenLabs | Wrong key, or `EL_HOST` is the EU host with a non-EU key |
| `invalid_request` mentioning commit strategy | `turn_prediction` used with `scribe_v2_realtime`; it needs `scribe_v3_live` |
| Health check works locally but not via tunnel | A new quick tunnel can take ~30 s to resolve. If the log says `Tunnel not found`, it expired: restart `npm run tunnel` and update the URL in Cognigy |
| Turn ends too early on hesitations | The 1.5 s silence fallback fired. Raise `vad_silence_threshold_secs` |

Health check: `GET /health` returns the defaults and the ElevenLabs host.

## Hosting

Any container host with TLS works (WebSockets must be allowed). `Dockerfile` included:

```bash
docker build -t scribe-adapter .
docker run -p 8090:8090 -e ELEVENLABS_API_KEY=... -e ADAPTER_SECRET=... scribe-adapter
```

Keep the key and secret in the platform's secret store. The live view only answers on
`localhost`, so it is not exposed on a hosted instance.

## Privacy and limits

- Transcripts are personal data. The live view is served to localhost only (never through the
  tunnel or a proxy), and terminal logging of text is off unless `LOG_TEXT=1`.
- One ElevenLabs session per VG recognition (per user turn). Connecting takes ~250–400 ms; audio is
  buffered meanwhile, so nothing is lost.
- `confidence` is always 1 (ElevenLabs doesn't return one). Empty commits are dropped, so VG's own
  no-input timer still handles silence.
- The adapter uses its own ElevenLabs key, not a key stored in Cognigy.

## Repo layout

```
src/scribe-adapter.js   the adapter (HTTP + WebSocket server, protocol translation, live-view events)
src/ws.js               minimal RFC 6455 WebSocket client/server, no dependencies
src/ui.html             live view
tools/fake-vg.js        test client that behaves like Cognigy VG
tools/setup.js          creates .env + secret
tools/make-test-audio.sh
docs/                   how it works, Cognigy setup, turn prediction results
```
