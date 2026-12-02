# Cognigy setup, step by step

Assumes the adapter is running and reachable at `wss://<host>/` (see the README quick start).

## 1. Speech provider

*Voice Providers → Speech Providers → New speech provider*

| Field | Value | Note |
|---|---|---|
| Provider | Custom | |
| Name | `scribe-v3-live` | Becomes the **label** in VG |
| Credentials | create one holding the `ADAPTER_SECRET` (`npm run secret`) | Sent as `Authorization: Bearer …` |
| Vendor Name | `Elevenlabs` | Becomes the **vendor** `custom:Elevenlabs` (case-sensitive) |
| Use this provider for | STT only | |
| Custom STT URL | `wss://<host>/` | Optional query params, e.g. `?vad_silence_threshold_secs=3` |

If your Cognigy version shows no "Custom" provider, a VG admin can create the same thing in the
VG portal (*Speech → Add speech service → Custom*).

The mapping is the part people get wrong. The flow refers to the provider as
`vendor: "custom:" + Vendor Name` and `label: Name`, **not** as `custom:<Name>`.

## 2. Flow

```
Start → Set Session Config (TTS as you like, STT = a built-in vendor that works)
      → Code node (switch STT to the adapter)
      → Question (type Text) → Say "You said: {{input.text}}" → …
```

Code node:

```js
api.output(null, {
  _cognigy: { _voiceGateway2: { json: { voiceGateway2Config: {
    recognizer: { vendor: "custom:Elevenlabs", label: "scribe-v3-live", language: "en-US" }
  } } } }
});
```

Notes:
- Use `api.output(...)`. Assigning to a `_cognigy` variable sends nothing.
- Don't type the custom provider into the Set Session Config STT field (the dropdown doesn't list
  it). That value reaches VG first, and an unknown vendor ends the call.
- Keep barge-in and VG's own no-input timeouts generous, so they don't cut in before turn prediction.

## 3. Verify

1. `npm start`, open http://localhost:8090/
2. Call the bot. A card should appear when the Question node starts listening.
3. Cognigy *Logs / Conversations*: the user input arrives as `RECOGNIZED_SPEECH` with
   `vendor.name = "custom:Elevenlabs"`.

## When the call drops

| What you see | Meaning |
|---|---|
| Call ends ~0.5 s after start, `call_termination_by: system`, **no card in the live view** | VG couldn't set up the recognizer. Check the vendor/label mapping above, and that the SSC STT isn't the custom provider |
| Same, but the adapter terminal shows `rejected connection` | Secret mismatch |
| Card shows an error | Read it: usually `auth_error` (key/host) or `invalid_request` (model + strategy) |
| No card and the tunnel log says `Tunnel not found` | Quick tunnel expired: restart it and update the URL |

Tip: if the built-in ElevenLabs STT (with a label) also drops calls, test the flow once with
Microsoft STT to rule out the label before suspecting the adapter.
