// Test client that behaves like Cognigy VG / jambonz custom STT:
// start message, real-time LINEAR16 frames, trailing silence, stop. Prints transcripts and
// how long after the end of speech the final (commit) arrived.
//
// usage: node tools/fake-vg.js <file.s16le 8k mono> [ws://localhost:8090/] [silenceSecs=4]
//   make audio: ffmpeg -i in.mp3 -ac 1 -ar 8000 -f s16le out.raw
import { readFileSync } from "node:fs";
import { connect } from "../src/ws.js";

const [file, url = "ws://localhost:8090/", silence = "4"] = process.argv.slice(2);
if (!file) { console.error("usage: node tools/fake-vg.js <8k s16le file> [url] [silenceSecs]"); process.exit(2); }
const RATE = 8000, FRAME = RATE * 2 * 0.02; // 20 ms
const audio = readFileSync(file);
const total = Buffer.concat([audio, Buffer.alloc(RATE * 2 * Number(silence))]);
const speechEndMs = (audio.length / (RATE * 2)) * 1000;

const ws = await connect(url, { Authorization: `Bearer ${process.env.ADAPTER_SECRET}` });
const t0 = Date.now();
ws.on("message", (d) => {
  const m = JSON.parse(d);
  const t = Date.now() - t0, rel = t - speechEndMs;
  if (m.type === "transcription")
    console.log(`${String(t).padStart(6)}ms ${m.is_final ? "FINAL  " : "partial"} ${m.is_final ? `(${rel >= 0 ? "+" : ""}${Math.round(rel)}ms vs end of speech) ` : ""}${m.alternatives[0].transcript}`);
  else console.log(`${t}ms`, m);
});
ws.on("close", (c, r) => { console.log("closed", c, r); process.exit(0); });
ws.send(JSON.stringify({ type: "start", language: "en-US", format: "raw", encoding: "LINEAR16", interimResults: true, sampleRateHz: RATE, options: {} }));
let off = 0;
const iv = setInterval(() => {
  if (off >= total.length) { clearInterval(iv); ws.send(JSON.stringify({ type: "stop" })); return; }
  ws.send(total.subarray(off, off + FRAME)); off += FRAME;
}, 20);
console.log(`streaming ${(audio.length / RATE / 2).toFixed(1)}s speech + ${silence}s silence`);
