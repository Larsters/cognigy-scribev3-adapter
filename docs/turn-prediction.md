# Turn prediction: what to expect

## How it decides

ElevenLabs scores every partial transcript with `turn_probability` (0–1), using both the words and
the audio. It commits at **≥ 0.9**. Independently, the VAD silence fallback commits after
`vad_silence_threshold_secs` of silence (default **1.5 s**). Whichever fires first ends the turn.
The live view labels each commit as "turn prediction" (last p ≥ 0.9) or "silence fallback".

## Real phone call (Cognigy VG, 8 kHz, fallback raised to 3 s)

| Partial transcript | p |
|---|---|
| "Uh, well, so what happened is, uh, that, uh…" | 0 – 0.02 |
| "… my dog died." | 0.18 → 0.45 (no commit) |
| "… my dog died and that's it." | 0.88 → **0.94 → commit**, ~0.5 s after the last word |

It waited through every "uh" and through a full stop mid-answer, then answered quickly once the
caller had clearly finished.

## Synthetic audio (TTS-generated English, 8 kHz, via tools/fake-vg.js)

Times are from the end of speech to the final transcript.

| Setup | Clean sentence | Hesitant ("um, let me check… it's 457") |
|---|---|---|
| v3 Live, turn_prediction, fallback 1.5 s (default) | +1.97 s | +1.93 s (fallback fired first) |
| v3 Live, turn_prediction, fallback 3 s | +2.31 s | +3.35 s |
| v3 Live, vad 0.5 s | +1.06 s | not run |
| v2 Realtime, vad 0.5 s | +1.08 s | not run |
| v2 Realtime, turn_prediction | rejected (`invalid_request`) | |

Synthetic speech has none of the prosody cues the model uses, so it under-states turn prediction.
Judge on real calls.

## Suggested demo

1. URL `?vad_silence_threshold_secs=3`: say a hesitant answer and watch p stay low on "uh…", then
   jump at the real end.
2. URL `?commit_strategy=vad&vad_silence_threshold_secs=0.8`: same answer. A plain silence timer
   cuts in at the first pause.
