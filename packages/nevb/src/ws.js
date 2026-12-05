import { createHash } from 'node:crypto';

// WebSocket support (RFC 6455) implemented from scratch — no dependencies,
// in keeping with the rest of nevb. Routes are registered with app.ws() and
// upgrades are handled by App#handleUpgrade, which listen() wires to the
// HTTP server's 'upgrade' event automatically.

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_READY_STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WebSocketConnection {
  constructor(socket, { params = {}, request = null, maxPayload = 1024 * 1024, protocol = undefined } = {}) {
    this.socket = socket;
    this.params = params;
    this.request = request;
    this.protocol = protocol;
    this.maxPayload = maxPayload;
    this.readyState = WS_READY_STATE.OPEN;
    this._listeners = new Map();
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentSize = 0;
    this._closeSent = false;
    this._closeCode = 1006;
    this._closeReason = '';

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._emit('error', err));
    socket.on('close', () => {
      this.readyState = WS_READY_STATE.CLOSED;
      this._emit('close', this._closeCode, this._closeReason);
    });
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return this;
  }

  off(event, fn) {
    this._listeners.get(event)?.delete(fn);
    return this;
  }

  _emit(event, ...args) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(...args); } catch (err) { if (event !== 'error') this._emit('error', err); }
    }
  }

  send(data) {
    if (this.readyState !== WS_READY_STATE.OPEN) return false;
    if (typeof data === 'string') return this.socket.write(encodeFrame(0x1, Buffer.from(data)));
    if (data instanceof Uint8Array) return this.socket.write(encodeFrame(0x2, Buffer.from(data)));
    if (data instanceof ArrayBuffer) return this.socket.write(encodeFrame(0x2, Buffer.from(new Uint8Array(data))));
    throw new TypeError('[nevb] ws send() expects a string, Uint8Array, or ArrayBuffer');
  }

  ping(payload = '') {
    if (this.readyState !== WS_READY_STATE.OPEN) return false;
    const body = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload);
    if (body.length > 125) throw new RangeError('[nevb] ws ping payload must be <= 125 bytes');
    return this.socket.write(encodeFrame(0x9, body));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WS_READY_STATE.CLOSED || this.readyState === WS_READY_STATE.CLOSING) return;
    this.readyState = WS_READY_STATE.CLOSING;
    this._closeCode = code;
    this._closeReason = reason;
    const reasonBuf = Buffer.from(String(reason));
    const body = Buffer.alloc(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    this._closeSent = true;
    try {
      this.socket.write(encodeFrame(0x8, body), () => {
        // Give the peer a brief moment to echo the close frame back.
        setTimeout(() => this.socket.end(), 250).unref?.();
      });
    } catch {
      this.socket.end();
    }
  }

  terminate() {
    this.socket.destroy();
  }

  _fail(code, reason = '') {
    this._closeCode = code;
    this._closeReason = reason;
    if (!this._closeSent && this.readyState === WS_READY_STATE.OPEN) {
      this._closeSent = true;
      this.readyState = WS_READY_STATE.CLOSING;
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      try { this.socket.write(encodeFrame(0x8, body)); } catch { /* socket already gone */ }
    }
    this.socket.end();
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      const frame = this._readFrame();
      if (!frame) return;
      if (frame.error) return this._fail(1002, frame.error);
      const { fin, opcode, payload } = frame;

      if (opcode === 0x8) {
        // Close: record the peer's code/reason, echo once, end.
        this._closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this._closeReason = payload.length > 2 ? payload.subarray(2).toString() : '';
        if (!this._closeSent) {
          this._closeSent = true;
          try { this.socket.write(encodeFrame(0x8, payload)); } catch { /* ignore */ }
        }
        this.readyState = WS_READY_STATE.CLOSING;
        this.socket.end();
        return;
      }
      if (opcode === 0x9) {
        if (this.readyState === WS_READY_STATE.OPEN) {
          try { this.socket.write(encodeFrame(0xA, payload)); } catch { /* ignore */ }
        }
        continue;
      }
      if (opcode === 0xA) {
        this._emit('pong', payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) {
          if (this._fragmentOpcode !== 0) return this._fail(1002, 'new message started before the previous one finished');
          this._fragmentOpcode = opcode;
          this._fragmentSize = 0;
          this._fragments = [];
        } else if (this._fragmentOpcode === 0) {
          return this._fail(1002, 'continuation frame without a message in progress');
        }
        this._fragmentSize += payload.length;
        if (this._fragmentSize > this.maxPayload) return this._fail(1009, 'message too large');
        this._fragments.push(payload);
        if (!fin) continue;
        const full = this._fragments.length === 1 ? this._fragments[0] : Buffer.concat(this._fragments);
        const messageOpcode = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = 0;
        this._fragmentSize = 0;
        this._emit('message', messageOpcode === 0x1 ? full.toString() : full, messageOpcode === 0x1);
        continue;
      }
      return this._fail(1002, `unknown opcode ${opcode}`);
    }
  }

  _readFrame() {
    const buf = this._buf;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload) && (opcode === 0x1 || opcode === 0x2 || opcode === 0x0)) {
        return { error: 'message too large' };
      }
      len = Number(big);
      offset = 10;
    }
    // RFC 6455 §5.3: every client frame MUST be masked.
    if (!masked) return { error: 'client frames must be masked' };
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    const raw = buf.subarray(offset + 4, offset + 4 + len);
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i & 3];
    this._buf = buf.subarray(offset + 4 + len);
    // Control frames must not be fragmented and are at most 125 bytes.
    if (opcode >= 0x8 && (!fin || len > 125)) return { error: 'invalid control frame' };
    return { fin, opcode, payload };
  }
}

// Validate an upgrade request and complete the handshake. Returns a
// WebSocketConnection, or null after writing an HTTP error to the socket.
export function acceptUpgrade(req, socket, head, { params, maxPayload, protocols } = {}) {
  const fail = (status, text) => {
    try {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
    } catch { /* ignore */ }
    socket.destroy();
    return null;
  };
  const headers = req.headers ?? {};
  const upgrade = String(headers.upgrade ?? '').toLowerCase();
  const connection = String(headers.connection ?? '').toLowerCase();
  const key = headers['sec-websocket-key'];
  const version = headers['sec-websocket-version'];
  if (req.method !== 'GET' || upgrade !== 'websocket' || !connection.split(',').map((s) => s.trim()).includes('upgrade')) {
    return fail(400, 'Bad Request');
  }
  if (!key || typeof key !== 'string') return fail(400, 'Bad Request');
  if (version !== undefined && version !== '13') return fail(426, 'Upgrade Required');

  let protocol;
  if (Array.isArray(protocols) && protocols.length && headers['sec-websocket-protocol']) {
    const offered = String(headers['sec-websocket-protocol']).split(',').map((s) => s.trim());
    protocol = offered.find((p) => protocols.includes(p));
  }
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
  ];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(lines.join('\r\n') + '\r\n\r\n');
  socket.setNoDelay?.(true);

  const conn = new WebSocketConnection(socket, { params, request: req, maxPayload, protocol });
  if (head && head.length) conn._onData(head);
  return conn;
}
