import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { App, listen, acceptKey } from '../src/index.js';

// A minimal raw-socket WebSocket client: just enough of RFC 6455 to test
// the server honestly (real handshake, real masked frames over TCP).
function clientFrame(opcode, payload, { fin = true, masked = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = randomBytes(4);
  let header;
  if (body.length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, (masked ? 0x80 : 0) | body.length]);
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = (masked ? 0x80 : 0) | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = (masked ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  if (!masked) return Buffer.concat([header, body]);
  const maskedBody = Buffer.alloc(body.length);
  for (let i = 0; i < body.length; i++) maskedBody[i] = body[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, maskedBody]);
}

class TestClient {
  constructor(socket, rest) {
    this.socket = socket;
    this.buf = rest;
    this.frames = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this._drain();
    });
    // Bytes that arrived together with the 101 response are already a
    // complete frame (e.g. a welcome message) — drain them immediately
    // instead of waiting for a next chunk that may never come.
    this._drain();
  }

  _drain() {
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = (this.buf[0] & 0x80) !== 0;
      const opcode = this.buf[0] & 0x0f;
      let len = this.buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buf.length < offset + len) return;
      const payload = this.buf.subarray(offset, offset + len);
      this.buf = this.buf.subarray(offset + len);
      const frame = { fin, opcode, payload };
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.frames.push(frame);
    }
  }

  send(opcode, payload, options) {
    this.socket.write(clientFrame(opcode, payload, options));
  }

  nextFrame(timeout = 3000) {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a frame')), timeout);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close() {
    this.socket.destroy();
  }
}

async function connect(port, path, { key = randomBytes(16).toString('base64'), extraHeaders = '' } = {}) {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
  );
  const response = await new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const onData = (chunk) => {
      data = Buffer.concat([data, chunk]);
      const idx = data.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.off('data', onData);
      resolve({ head: data.subarray(0, idx).toString(), rest: data.subarray(idx + 4), expectedAccept: acceptKey(key) });
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
  return { client: new TestClient(socket, response.rest), response };
}

describe('nevb WebSocket (RFC 6455)', () => {
  let server;
  let port;
  let chatRoute;
  const app = new App({ silent: true });

  app.ws('/echo', (conn) => {
    conn.on('message', (data, isText) => conn.send(isText ? `echo:${data}` : data));
  });
  chatRoute = app.ws('/room/:name', (conn, { params }) => {
    conn.on('message', (data) => chatRoute.broadcast(`${params.name}:${data}`, conn));
    conn.send(`welcome:${params.name}`);
  });
  app.ws('/small', (conn) => conn.on('message', (d) => conn.send(d)), { maxPayload: 8 });

  before(async () => {
    server = await listen(app, 0, '127.0.0.1');
    port = server.address().port;
  });
  after(() => {
    // Destroy any lingering upgraded sockets so close() cannot hang.
    for (const route of app.wsRoutes) for (const client of route.clients) client.terminate();
    server.close();
  });

  test('handshake completes with a correct Sec-WebSocket-Accept', async () => {
    const { client, response } = await connect(port, '/echo');
    assert.match(response.head, /^HTTP\/1\.1 101/);
    assert.ok(response.head.includes(`Sec-WebSocket-Accept: ${response.expectedAccept}`));
    client.close();
  });

  test('text echo round-trip, including a 16-bit length payload', async () => {
    const { client } = await connect(port, '/echo');
    client.send(0x1, 'halo');
    const f1 = await client.nextFrame();
    assert.equal(f1.opcode, 0x1);
    assert.equal(f1.payload.toString(), 'echo:halo');
    const long = 'x'.repeat(300);
    client.send(0x1, long);
    const f2 = await client.nextFrame();
    assert.equal(f2.payload.toString(), `echo:${long}`);
    client.close();
  });

  test('fragmented messages are reassembled before delivery', async () => {
    const { client } = await connect(port, '/echo');
    client.send(0x1, 'fra', { fin: false });
    client.send(0x0, 'gmented', { fin: true });
    const f = await client.nextFrame();
    assert.equal(f.payload.toString(), 'echo:fragmented');
    client.close();
  });

  test('ping is answered with a pong carrying the same payload', async () => {
    const { client } = await connect(port, '/echo');
    client.send(0x9, 'abc');
    const f = await client.nextFrame();
    assert.equal(f.opcode, 0xA);
    assert.equal(f.payload.toString(), 'abc');
    client.close();
  });

  test('route params work and broadcast reaches the other clients', async () => {
    const a = await connect(port, '/room/lobi');
    const b = await connect(port, '/room/lobi');
    try {
      assert.equal((await a.client.nextFrame()).payload.toString(), 'welcome:lobi');
      assert.equal((await b.client.nextFrame()).payload.toString(), 'welcome:lobi');
      a.client.send(0x1, 'hai');
      const got = await b.client.nextFrame();
      assert.equal(got.payload.toString(), 'lobi:hai');
      assert.equal(chatRoute.clients.size, 2);
    } finally {
      a.client.close();
      b.client.close();
    }
  });

  test('unmasked client frames are rejected with close code 1002', async () => {
    const { client } = await connect(port, '/echo');
    client.send(0x1, 'sneaky', { masked: false });
    const f = await client.nextFrame();
    assert.equal(f.opcode, 0x8);
    assert.equal(f.payload.readUInt16BE(0), 1002);
    client.close();
  });

  test('messages over maxPayload are rejected with close code 1009', async () => {
    const { client } = await connect(port, '/small');
    client.send(0x1, 'this is way more than eight bytes');
    const f = await client.nextFrame();
    assert.equal(f.opcode, 0x8);
    assert.equal(f.payload.readUInt16BE(0), 1009);
    client.close();
  });

  test('client close is echoed and the connection ends', async () => {
    const { client } = await connect(port, '/echo');
    const body = Buffer.alloc(2);
    body.writeUInt16BE(1000, 0);
    client.send(0x8, body);
    const f = await client.nextFrame();
    assert.equal(f.opcode, 0x8);
    assert.equal(f.payload.readUInt16BE(0), 1000);
    client.close();
  });

  test('upgrade to an unknown path is refused', async () => {
    const { client, response } = await connect(port, '/nope');
    assert.match(response.head, /^HTTP\/1\.1 404/);
    client.close();
  });

  test('subprotocol negotiation picks a protocol both sides offered', async () => {
    const app2 = new App({ silent: true });
    let seenProtocol;
    app2.ws('/proto', (conn) => { seenProtocol = conn.protocol; }, { protocols: ['chat.v2', 'chat.v1'] });
    const server2 = await listen(app2, 0, '127.0.0.1');
    try {
      const { client, response } = await connect(server2.address().port, '/proto', {
        extraHeaders: 'Sec-WebSocket-Protocol: chat.v1, chat.v2\r\n',
      });
      assert.match(response.head, /Sec-WebSocket-Protocol: chat\.v1/);
      assert.equal(seenProtocol, 'chat.v1');
      client.close();
    } finally {
      server2.close();
    }
  });
});
