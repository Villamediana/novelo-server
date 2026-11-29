// WebSocket by hand (RFC 6455), the server's side only: the phone talks to GPT-Live through here
// (src/live.js). Text and binary messages, ping/pong, close; nothing compressed, nothing fragmented
// on the way out. Zero dependencies, like the rest of the server.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Is this request asking to become a WebSocket (and in a way this server speaks)? */
export function wantsSocket(req) {
  return String(req.headers.upgrade ?? '').toLowerCase() === 'websocket'
    && /^[A-Za-z0-9+/]{22}==$/.test(String(req.headers['sec-websocket-key'] ?? ''))
    && String(req.headers['sec-websocket-version'] ?? '') === '13';
}

/** Says no before the upgrade, as an ordinary HTTP answer (the phone reads it like any other error). */
export function refuse(socket, status, body, headers = {}) {
  if (socket.destroyed) return;
  const json = Buffer.from(JSON.stringify(body));
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  socket.end(`HTTP/1.1 ${status} ${STATUS[status] ?? 'Error'}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${json.length}\r\nCache-Control: no-store\r\nConnection: close\r\n${extra}\r\n${json}`);
}

const STATUS = { 400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Entity', 426: 'Upgrade Required', 429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable' };

/** Says yes: the 101 goes out and from here the socket speaks frames. */
export function accept(req, socket, head, options = {}) {
  const key = String(req.headers['sec-websocket-key']);
  const sig = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${sig}\r\n\r\n`);
  return new Socket(socket, head, options);
}

/**
 * One open WebSocket. Events: 'message' (data: string | Buffer, binary: boolean), 'close' (code, reason).
 * A message bigger than [maxMessage] closes it (1009); nothing heard for [idleMs] (pings included) too.
 */
export class Socket extends EventEmitter {
  constructor(socket, head = Buffer.alloc(0), { maxMessage = 1 << 20, pingMs = 20_000 } = {}) {
    super();
    this.socket = socket;
    this.maxMessage = maxMessage;
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.partsSize = 0;
    this.partsBinary = false;
    this.closed = false;
    this.sentClose = false;
    this.lastHeard = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.finish(1006, ''));
    socket.on('error', () => this.finish(1006, ''));
    // A proxy on the way drops a connection that says nothing for long: a ping now and then.
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastHeard > pingMs * 3) return this.terminate();
      this.frame(0x9, Buffer.alloc(0));
    }, pingMs);
    this.pinger.unref();
    if (head?.length) this.feed(head);
  }

  get open() {
    return !this.closed && !this.sentClose;
  }

  /** A string goes as text, a Buffer as binary. */
  send(data) {
    if (!this.open) return false;
    if (Buffer.isBuffer(data)) this.frame(0x2, data);
    else this.frame(0x1, Buffer.from(String(data)));
    return true;
  }

  /** How much is still waiting to go out (a slow phone): the caller may drop audio rather than pile it up. */
  get buffered() {
    return this.socket.writableLength;
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.sentClose) return;
    this.sentClose = true;
    const r = Buffer.from(String(reason).slice(0, 120));
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.frame(0x8, payload);
    // The other side answers the close and hangs up; if it doesn't, the socket ends anyway.
    setTimeout(() => this.terminate(), 2000).unref();
  }

  terminate() {
    if (!this.socket.destroyed) this.socket.destroy();
    this.finish(1006, '');
  }

  finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    if (!this.socket.destroyed) this.socket.end();
    this.emit('close', code, reason);
  }

  frame(opcode, payload) {
    if (this.socket.destroyed) return;
    const n = payload.length;
    let header;
    if (n < 126) {
      header = Buffer.from([0x80 | opcode, n]);
    } else if (n < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(n, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(n), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  feed(data) {
    if (this.closed) return;
    this.lastHeard = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let at = 2;
      if (b0 & 0x70) return this.fail(1002, 'rsv');
      // A phone (a client) always masks what it sends.
      if (!masked) return this.fail(1002, 'unmasked');
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.fail(1009, 'too big');
        len = Number(big);
        at = 10;
      }
      if (len > this.maxMessage) return this.fail(1009, 'too big');
      if (this.buf.length < at + 4 + len) return;
      const mask = this.buf.subarray(at, at + 4);
      const payload = Buffer.from(this.buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(at + 4 + len);
      if (opcode >= 0x8) {
        if (!fin || len > 125) return this.fail(1002, 'control');
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          if (!this.sentClose) {
            this.sentClose = true;
            this.frame(0x8, payload.subarray(0, 2));
          }
          this.finish(code, payload.subarray(2).toString('utf8'));
          return;
        }
        if (opcode === 0x9) this.frame(0xa, payload);
        continue;
      }
      if (opcode === 0x0) {
        if (!this.parts.length) return this.fail(1002, 'continuation');
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.parts.length) return this.fail(1002, 'interleaved');
        this.partsBinary = opcode === 0x2;
      } else {
        return this.fail(1002, 'opcode');
      }
      this.parts.push(payload);
      this.partsSize += payload.length;
      if (this.partsSize > this.maxMessage) return this.fail(1009, 'too big');
      if (!fin) continue;
      const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
      const binary = this.partsBinary;
      this.parts = [];
      this.partsSize = 0;
      this.emit('message', binary ? whole : whole.toString('utf8'), binary);
      if (this.closed) return;
    }
  }

  fail(code, reason) {
    this.close(code, reason);
    this.buf = Buffer.alloc(0);
  }
}
