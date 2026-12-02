# How it works

## Why an adapter is needed

1. **Turn prediction needs `model_id=scribe_v3_live`.** ElevenLabs rejects
   `commit_strategy=turn_prediction` on `scribe_v2_realtime` with `invalid_request`.
2. **VG's built-in ElevenLabs recognizer can't request it.** Its ElevenLabs options only offer
   `commitStrategy: manual | vad` and have no model field. "Advanced parameters" are not forwarded.
3. **A custom speech provider can't point straight at ElevenLabs.** jambonz (the engine under
   Cognigy VG) speaks its own custom-STT protocol, and ElevenLabs speaks a different one with
   different auth. Query parameters on the URL alone don't help.

So something has to sit in the middle and translate. This adapter does that.

## One user turn, step by step

1. When the bot listens (Question node), VG opens a WebSocket to the adapter with
   `Authorization: Bearer <secret>` and sends:
   `{"type":"start","language":"en-US","format":"raw","encoding":"LINEAR16","sampleRateHz":8000,"interimResults":true,"options":{}}`
2. The adapter checks the secret, then opens
   `wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&commit_strategy=turn_prediction&audio_format=pcm_8000&language_code=en`
   with `xi-api-key`.
3. VG streams binary 16-bit PCM frames. The adapter wraps each frame as
   `{"message_type":"input_audio_chunk","audio_base_64":"…","sample_rate":8000,"commit":false}`.
   Frames that arrive before ElevenLabs is ready are buffered, not dropped.
4. ElevenLabs sends `partial_transcript` (text + `turn_probability`) while the caller speaks.
   The adapter forwards these as `{"type":"transcription","is_final":false,…}`.
5. When ElevenLabs decides the turn is over, it sends `committed_transcript`. The adapter forwards it as
   `{"type":"transcription","is_final":true,"alternatives":[{"transcript":"…","confidence":1}]}`.
   Cognigy continues the flow with it as `input.text`.
6. VG sends `{"type":"stop"}` and both sockets close. If speech is still uncommitted at that point,
   the adapter forces a commit first.

Errors from ElevenLabs (auth, quota, invalid request) are sent to VG as `{"type":"error","error":"…"}`.

## Who decides the end of the turn

ElevenLabs does, not the adapter. Under `turn_prediction`, ElevenLabs commits when
`turn_probability ≥ 0.9`. Its VAD silence fallback (`vad_silence_threshold_secs`, default 1.5 s)
still applies and can commit first. The adapter only selects the strategy and passes results through.

## Live view

The adapter emits an internal event per step (start, session ready, partial with probability,
commit, close, error). `GET /events` streams them as server-sent events and `GET /` serves the
page. Both answer only when the request comes from `localhost` (no `cf-connecting-ip`, Host =
localhost), so they are never reachable through the tunnel.

## References

- ElevenLabs realtime STT API: https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime
- jambonz custom STT providers: https://docs.jambonz.org/guides/features/custom-stt-providers
