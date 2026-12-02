// Scribe adapter: Cognigy Voice Gateway (jambonz) custom STT  <->  ElevenLabs realtime STT.
//
// Why it exists: VG's built-in ElevenLabs recognizer only supports commit strategy manual|vad and
// cannot pick scribe_v3_live, which turn_prediction requires. jambonz's custom-STT protocol differs
// from ElevenLabs' protocol, so a URL with query params is not enough; this process translates.
//
// jambonz -> us:   {type:"start", language, format:"raw", encoding:"LINEAR16", sampleRateHz, interimResults, options}
//                  then binary LINEAR16 mono frames, then {type:"stop"}. Auth: "Authorization: Bearer <secret>".
// us -> jambonz:   {type:"transcription", is_final, alternatives:[{transcript, confidence}], language, channel}
//                  or {type:"error", error}
// us -> 11labs:    wss://<host>/v1/speech-to-text/realtime?model_id=..&commit_strategy=..&audio_format=pcm_<rate>..
//                  {"message_type":"input_audio_chunk","audio_base_64":..,"sample_rate":..,"commit":false}
// 11labs -> us:    session_started | partial_transcript | committed_transcript[_with_timestamps] | errors
//
// Run: npm start   (reads .env; see README.md)
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { acceptUpgrade, connect } from "./ws.js";

const PORT = Number(process.env.ADAPTER_PORT || 8090);
const SECRET = process.env.ADAPTER_SECRET || "";
const EL_KEY = process.env.ELEVENLABS_API_KEY || "";
const EL_HOST = process.env.EL_HOST || "api.elevenlabs.io"; // EU residency: api.eu.residency.elevenlabs.io (needs an EU-workspace key)
const LOG_TEXT = process.env.LOG_TEXT === "1"; // transcripts can be personal data: off by default

// Defaults sent to ElevenLabs. Override per call via the custom provider URL query or customOptions.options.
const DEFAULTS = {
  model_id: process.env.EL_MODEL || "scribe_v3_live",
  commit_strategy: process.env.EL_COMMIT || "turn_prediction",
};
// Only these keys are forwarded to ElevenLabs (from URL query or start.options).
const PASS = new Set([
  "model_id", "commit_strategy", "language_code", "vad_threshold", "vad_silence_threshold_secs",
  "min_speech_duration_ms", "min_silence_duration_ms", "keyterms", "include_timestamps", "no_verbatim",
  "enable_logging", "filter_background_audio", "keepalive_interval_ms", "secondary_languages", "multilang_mode",
]);
const RATES = new Set([8000, 16000, 22050, 24000, 44100, 48000]);

if (!SECRET) { console.error("ADAPTER_SECRET is not set (shared secret Cognigy sends as Bearer token)."); process.exit(1); }
if (!EL_KEY) { console.error("ELEVENLABS_API_KEY is not set."); process.exit(1); }

// Live UI (localhost only): server-sent events with per-turn partials, turn probability and commits.
const UI_HTML = fs.readFileSync(new URL("./ui.html", import.meta.url));
const uiClients = new Set();
const uiBacklog = [];
function ui(ev) {
  ev.at = Date.now();
  uiBacklog.push(ev); if (uiBacklog.length > 500) uiBacklog.shift();
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of uiClients) res.write(line);
}
const isLocal = (req) => !req.headers["cf-connecting-ip"] && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || "");

const log = (id, ...a) => console.log(new Date().toISOString(), `[${id}]`, ...a);
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function authorized(req, url) {
  const h = req.headers.authorization || "";
  const bearer = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const q = url.searchParams.get("secret") || ""; // fallback for clients that can't set headers
  return (bearer && safeEq(bearer, SECRET)) || (q && safeEq(q, SECRET));
}

function buildElUrl(start, query) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(DEFAULTS)) p.set(k, v);
  for (const [k, v] of query) if (PASS.has(k)) p.set(k, v);
  for (const [k, v] of Object.entries(start.options || {})) {
    if (!PASS.has(k) || v == null) continue;
    if (Array.isArray(v)) { p.delete(k); v.forEach((x) => p.append(k, String(x))); } else p.set(k, String(v));
  }
  if (!p.has("language_code") && start.language) p.set("language_code", String(start.language).split(/[-_]/)[0].toLowerCase());
  const rate = RATES.has(Number(start.sampleRateHz)) ? Number(start.sampleRateHz) : 8000;
  p.set("audio_format", `pcm_${rate}`);
  return { url: `wss://${EL_HOST}/v1/speech-to-text/realtime?${p}`, rate, params: p };
}

function handle(vg, req, url) {
  const id = crypto.randomBytes(3).toString("hex");
  const t0 = Date.now();
  const ms = () => `+${Date.now() - t0}ms`;
  let el = null, elReady = false, rate = 8000, lang = "en";
  let pending = [];           // audio received before the ElevenLabs socket opened
  let lastPartial = "", stopping = false, bytes = 0, lastP = null, lastPartialAt = 0;

  const toVg = (obj) => vg.open && vg.send(JSON.stringify(obj));
  const vgError = (msg) => { log(id, ms(), "ERROR", msg); ui({ type: "error", id, ms: Date.now() - t0, msg }); toVg({ type: "error", error: msg }); };
  const sendAudio = (buf) => el.send(JSON.stringify({
    message_type: "input_audio_chunk", audio_base_64: buf.toString("base64"), sample_rate: rate, commit: false,
  }));
  const closeAll = (why) => {
    log(id, ms(), "closing:", why, `audio=${(bytes / (rate * 2)).toFixed(1)}s`);
    ui({ type: "close", id, ms: Date.now() - t0, why, audioSecs: +(bytes / (rate * 2)).toFixed(1) });
    if (el?.open) el.close(1000, "done");
    if (vg.open) vg.close(1000, "done");
  };

  vg.on("message", async (data, isBinary) => {
    if (isBinary) {
      bytes += data.length;
      if (elReady) sendAudio(data); else pending.push(data);
      return;
    }
    let msg; try { msg = JSON.parse(data); } catch { return vgError("bad JSON from client"); }

    if (msg.type === "start") {
      const built = buildElUrl(msg, url.searchParams);
      rate = built.rate; lang = msg.language || built.params.get("language_code");
      ui({ type: "start", id, params: Object.fromEntries(built.params), language: msg.language, rate });
      log(id, ms(), "start", JSON.stringify({ language: msg.language, sampleRateHz: msg.sampleRateHz, interim: msg.interimResults }),
        "->", built.params.toString());
      try {
        const tc = Date.now();
        el = await connect(built.url, { "xi-api-key": EL_KEY });
        ui({ type: "upstream", id, ms: Date.now() - t0, connectMs: Date.now() - tc, host: EL_HOST });
      } catch (e) { vgError(`elevenlabs connect failed: ${e.message}`); return closeAll("upstream connect failed"); }
      el.on("message", (raw) => onEl(raw));
      el.on("close", (code, reason) => {
        log(id, ms(), "elevenlabs closed", code, reason);
        if (code !== 1000 && !stopping) vgError(`elevenlabs closed ${code} ${reason}`);
        // small delay: an error message can arrive right after the close frame; let it reach the client
        setTimeout(() => { if (vg.open) closeAll("upstream closed"); }, 100);
      });
      el.on("error", (e) => log(id, ms(), "elevenlabs socket error", e.message));
      elReady = true;
      for (const b of pending) sendAudio(b);
      pending = [];
    } else if (msg.type === "stop") {
      stopping = true;
      // Flush: if there is uncommitted speech, force a commit and give it a moment.
      if (el?.open && lastPartial) {
        el.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: "", sample_rate: rate, commit: true }));
        setTimeout(() => closeAll("stop (flushed)"), 1500);
      } else closeAll("stop");
    }
  });
  vg.on("close", () => { if (el?.open) el.close(1000, "client gone"); log(id, ms(), "client closed"); });
  vg.on("error", (e) => log(id, ms(), "client socket error", e.message));

  function onEl(raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const t = m.message_type;
    if (t === "session_started") { ui({ type: "ready", id, ms: Date.now() - t0, model: m.config?.model_id, vadSecs: m.config?.vad_silence_threshold_secs }); return log(id, ms(), "session_started", JSON.stringify(m.config || {})); }
    if (t === "partial_transcript") {
      const text = (m.text || "").trim();
      const p = m.turn_probability ?? null;
      if (text && (text !== lastPartial || p !== lastP)) { lastP = p; if (text.replace(/[^\p{L}\p{N}]/gu, "") !== lastPartial.replace(/[^\p{L}\p{N}]/gu, "")) lastPartialAt = Date.now(); ui({ type: "partial", id, ms: Date.now() - t0, text, p }); }
      if (!text || text === lastPartial) return;
      lastPartial = text;
      if (LOG_TEXT) log(id, ms(), "partial:", text, m.turn_probability != null ? `p=${m.turn_probability}` : "");
      return toVg({ type: "transcription", is_final: false, alternatives: [{ transcript: text, confidence: 1 }], language: lang, channel: 1 });
    }
    if (t === "committed_transcript" || t === "committed_transcript_with_timestamps") {
      if (t === "committed_transcript_with_timestamps" && !m.words) return; // avoid double finals
      const text = (m.text || "").trim();
      log(id, ms(), `COMMIT (${text.length} chars)`, LOG_TEXT ? JSON.stringify(text) : "");
      ui({ type: "commit", id, ms: Date.now() - t0, text, sinceLastPartialMs: lastPartialAt ? Date.now() - lastPartialAt : null, p: lastP });
      lastPartial = "";
      if (!text) return; // empty commit: don't end the user's turn with nothing
      toVg({ type: "transcription", is_final: true, alternatives: [{ transcript: text, confidence: 1 }], language: lang, channel: 1 });
      if (stopping) closeAll("final after stop");
      return;
    }
    // Everything else is an error or something new: surface it.
    const err = m.error || m.message || m.detail || t;
    if (/error|exceeded|limit|throttl|invalid|terms|exhausted|overflow/i.test(String(t))) return vgError(`elevenlabs ${t}: ${err}`);
    log(id, ms(), "unhandled elevenlabs message", t);
  }
}

const server = http.createServer((req, res) => {
  if ((req.url === "/" || req.url === "/ui") && isLocal(req)) { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(UI_HTML); }
  if (req.url === "/events" && isLocal(req)) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    for (const ev of uiBacklog) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    uiClients.add(res); req.on("close", () => uiClients.delete(res)); return;
  }
  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, defaults: DEFAULTS, host: EL_HOST })); }
  res.writeHead(426, { "content-type": "text/plain" }); res.end("WebSocket only (custom STT for Cognigy VG)\n");
});
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (!authorized(req, url)) {
    console.log(new Date().toISOString(), "rejected connection (bad or missing Bearer secret) from", req.socket.remoteAddress);
    ui({ type: "rejected", reason: "bad or missing Bearer secret" });
    return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
  }
  const vg = acceptUpgrade(req, socket, head);
  if (vg) ui({ type: "connected" });
  if (vg) handle(vg, req, url);
});
server.listen(PORT, () => console.log(`scribe adapter on :${PORT}  ->  wss://${EL_HOST}  defaults ${JSON.stringify(DEFAULTS)}\nlive UI (this machine only): http://localhost:${PORT}/`));
