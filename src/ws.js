// Minimal RFC 6455 WebSocket, both sides, no dependencies.
// Server: acceptUpgrade(req, socket, head) -> Conn. Client: connect(url, headers) -> Promise<Conn>.
// Enough for a speech bridge: text + binary messages, fragmentation, ping/pong, close.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 16 * 1024 * 1024;

export class Conn extends EventEmitter {
  // events: "message" (data: Buffer|string, isBinary), "close" (code, reason), "error"
  constructor(socket, { mask, head }) {
    super();
    this.socket = socket;
    this.mask = mask; // clients must mask, servers must not
    // Bytes that came with the handshake go first in the buffer, so later socket data is appended
    // after them (in order). drain() parses them once the caller has attached its listeners.
    this.buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.frags = [];
    this.fragOp = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on("data", (d) => this.#onData(d));
    socket.on("close", () => this.#finish(1006, ""));
    socket.on("error", (e) => { this.emit("error", e); this.#finish(1006, e.message); });
  }

  get open() { return !this.closed; }

  drain() { if (!this.closed && this.buf.length) this.#onData(Buffer.alloc(0)); }

  send(data) {
    if (this.closed) return;
    const isText = typeof data === "string";
    this.#write(isText ? 1 : 2, isText ? Buffer.from(data) : data);
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const r = Buffer.from(reason);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0); r.copy(p, 2);
    this.#write(8, p);
    this.socket.end();
    this.#finish(code, reason);
  }

  #finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  #write(op, payload) {
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
    else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = 0x80 | op;
    if (this.mask) {
      head[1] |= 0x80;
      const key = crypto.randomBytes(4);
      const out = Buffer.from(payload);
      for (let i = 0; i < out.length; i++) out[i] ^= key[i & 3];
      this.socket.write(Buffer.concat([head, key, out]));
    } else {
      this.socket.write(Buffer.concat([head, payload]));
    }
  }

  #onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MESSAGE) return this.close(1009, "too big");
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const key = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = this.buf.subarray(need);
      this.#onFrame(fin, op, payload);
      if (this.closed) return;
    }
  }

  #onFrame(fin, op, payload) {
    if (op === 8) { // close
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString() : "";
      if (!this.closed) { this.#write(8, payload.subarray(0, 2)); this.socket.end(); }
      return this.#finish(code, reason);
    }
    if (op === 9) return this.#write(10, payload); // ping -> pong
    if (op === 10) return; // pong
    if (op === 1 || op === 2) { this.fragOp = op; this.frags = [payload]; }
    else if (op === 0) this.frags.push(payload);
    else return this.close(1002, "bad opcode");
    if (!fin) return;
    const data = Buffer.concat(this.frags);
    this.frags = [];
    if (this.fragOp === 1) this.emit("message", data.toString("utf8"), false);
    else this.emit("message", data, true);
  }
}

export function acceptUpgrade(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return null; }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  const proto = req.headers["sec-websocket-protocol"]?.split(",")[0]?.trim();
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n` + (proto ? `Sec-WebSocket-Protocol: ${proto}\r\n` : "") + "\r\n",
  );
  const conn = new Conn(socket, { mask: false, head });
  setImmediate(() => conn.drain());
  return conn;
}

export function connect(url, headers = {}, timeoutMs = 10000) {
  const u = new URL(url);
  const secure = u.protocol === "wss:" || u.protocol === "https:";
  const key = crypto.randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      host: u.hostname, port: u.port || (secure ? 443 : 80), path: u.pathname + u.search,
      headers: { ...headers, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key },
      timeout: timeoutMs,
    });
    req.on("upgrade", (res, socket, head) => {
      const expect = crypto.createHash("sha1").update(key + GUID).digest("base64");
      if (res.headers["sec-websocket-accept"] !== expect) { socket.destroy(); return reject(new Error("bad accept header")); }
      // Handshake leftovers (e.g. an immediate error + close) are queued in order and parsed after
      // the caller has attached listeners, otherwise they would be lost or overtaken by later data.
      const conn = new Conn(socket, { mask: true, head });
      resolve(conn);
      setImmediate(() => conn.drain());
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => reject(new Error(`handshake HTTP ${res.statusCode}: ${body.slice(0, 300)}`)));
    });
    req.on("timeout", () => req.destroy(new Error("handshake timeout")));
    req.on("error", reject);
    req.end();
  });
}
