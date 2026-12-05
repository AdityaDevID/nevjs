import { Context, toResponse } from './context.js';
import { acceptUpgrade } from './ws.js';
import { HttpError, STATUS_TEXT } from './http-error.js';
import { compile, matchSegs, splitPath } from './router.js';

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];

function defaultNotFound(c) {
  return c.json({ error: 'Not Found', status: 404 }, 404);
}

function defaultError(err, c) {
  let status = 500;
  if (err instanceof HttpError) status = err.status;
  else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) status = err.status;
  if (status >= 500 && !c.app.options.silent) console.error('[nevb] unhandled error:', err);
  const expose = status < 500 || c.app.options.exposeErrors;
  const body = { error: expose ? err?.message || STATUS_TEXT[status] : STATUS_TEXT[status] ?? 'Error', status };
  if (expose && err?.details !== undefined) body.details = err.details;
  return c.json(body, status);
}

function withContextHeaders(res, extra) {
  if (extra.keys().next().done) return res;
  const apply = (target) => {
    for (const [k, v] of extra) {
      if (k === 'set-cookie' || k === 'vary') target.headers.append(k, v);
      else if (!target.headers.has(k)) target.headers.set(k, v);
    }
  };
  try {
    apply(res);
    return res;
  } catch {
    const copy = new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
    apply(copy);
    return copy;
  }
}

export class App {
  constructor(options = {}) {
    this.options = { trustProxy: false, maxBodySize: 1024 * 1024, exposeErrors: false, silent: false, ...options };
    this.entries = [];
    this.wsRoutes = [];
    this.errorHandler = defaultError;
    this.notFoundHandler = defaultNotFound;
  }

  // Register a WebSocket route (RFC 6455, see ws.js). The handler receives
  // (conn, { params, request }) once the upgrade completes. Returns a route
  // handle with the live `clients` set and a broadcast() helper.
  ws(path, handler, options = {}) {
    if (typeof handler !== 'function') throw new TypeError('app.ws() expects a handler function');
    const route = {
      path,
      segs: compile(path),
      handler,
      options,
      clients: new Set(),
      broadcast(data, except = null) {
        let sent = 0;
        for (const client of route.clients) {
          if (client !== except && client.send(data)) sent++;
        }
        return sent;
      },
    };
    this.wsRoutes.push(route);
    return route;
  }

  // Complete a WebSocket upgrade for a raw Node req/socket pair (the
  // 'upgrade' event of an http.Server). listen() wires this automatically;
  // call it yourself when you create the HTTP server by hand. Returns the
  // connection, or null when no route matched / the handshake failed.
  handleUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return null;
    }
    const parts = splitPath(pathname);
    for (const route of this.wsRoutes) {
      const params = matchSegs(route.segs, parts);
      if (!params) continue;
      const conn = acceptUpgrade(req, socket, head, {
        params,
        maxPayload: route.options.maxPayload ?? this.options.maxBodySize,
        protocols: route.options.protocols,
      });
      if (!conn) return null;
      route.clients.add(conn);
      conn.on('close', () => route.clients.delete(conn));
      try {
        route.handler(conn, { params, request: req });
      } catch (err) {
        if (!this.options.silent) console.error('[nevb] ws handler failed:', err);
        conn.terminate();
      }
      return conn;
    }
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    } catch { /* ignore */ }
    socket.destroy();
    return null;
  }

  use(...args) {
    let path = '/';
    if (typeof args[0] === 'string') path = args.shift();
    const segs = compile(path);
    for (const fn of args.flat()) {
      if (typeof fn !== 'function') throw new TypeError('app.use() expects functions');
      this.entries.push({ kind: 'mw', method: null, segs, prefix: true, fn });
    }
    return this;
  }

  on(method, path, ...handlers) {
    const list = handlers.flat();
    if (!list.length) throw new TypeError(`app.${method.toLowerCase()}('${path}') needs a handler`);
    const segs = compile(path);
    const m = method.toUpperCase() === 'ALL' ? null : method.toUpperCase();
    list.forEach((fn, i) => {
      if (typeof fn !== 'function') throw new TypeError('handlers must be functions');
      this.entries.push({ kind: i === list.length - 1 ? 'route' : 'mw', method: m, segs, prefix: false, fn });
    });
    return this;
  }

  all(path, ...handlers) {
    return this.on('ALL', path, ...handlers);
  }

  route(prefix, sub) {
    const base = compile(prefix);
    for (const e of sub.entries) this.entries.push({ ...e, segs: [...base, ...e.segs] });
    return this;
  }

  onError(fn) {
    this.errorHandler = fn;
    return this;
  }

  notFound(fn) {
    this.notFoundHandler = fn;
    return this;
  }

  async fetch(request, env) {
    const c = new Context(request, env, this);
    const parts = splitPath(c.path);
    const chain = [];
    for (const e of this.entries) {
      if (e.method && e.method !== c.method && !(e.method === 'GET' && c.method === 'HEAD')) continue;
      const params = matchSegs(e.segs, parts, e.prefix);
      if (params) chain.push({ fn: e.fn, params, isRoute: e.kind === 'route' });
    }

    const run = async (i) => {
      if (i >= chain.length) {
        // Falling off the chain means "not found": preset 404 so a custom
        // notFound handler that returns nothing still answers 404.
        if (c._status === undefined) c._status = 404;
        return toResponse(c, await this.notFoundHandler(c));
      }
      const item = chain[i];
      c.params = item.params;
      let called = false;
      let downstream;
      const next = () => {
        if (called) throw new Error('next() called more than once');
        called = true;
        downstream = run(i + 1);
        return downstream;
      };
      let out;
      try {
        out = await item.fn(c, next);
      } catch (err) {
        // The middleware threw after starting downstream work: observe the
        // downstream promise so its rejection is never left floating, but
        // let the middleware's own error win.
        if (called) {
          try { await downstream; } catch { /* already have an error */ }
        }
        throw err;
      }
      if (called) {
        // Fire-and-forget next(): even when the middleware returns its own
        // response without awaiting next(), the downstream promise must be
        // awaited/observed here — otherwise a downstream failure becomes an
        // unhandledRejection. Semantics: downstream completion is always
        // awaited; if the middleware itself succeeded but downstream failed,
        // the downstream error propagates; if both succeed and the
        // middleware returned its own value, that value wins (the downstream
        // response is discarded, but it was still run to completion).
        const downRes = await downstream;
        if (out === undefined) return downRes;
        return toResponse(c, out);
      }
      if (out === undefined) {
        if (item.isRoute) return new Response(null, { status: 204 });
        return next();
      }
      return toResponse(c, out);
    };

    let res;
    try {
      res = await run(0);
    } catch (err) {
      try {
        // Preset the error status so a log-only onError handler (returns
        // undefined) still answers 500 / the HttpError status, not 204.
        if (c._status === undefined) {
          c._status = err instanceof HttpError || (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) ? err.status : 500;
        }
        res = toResponse(c, await this.errorHandler(err, c));
      } catch (err2) {
        console.error('[nevb] error handler failed:', err2);
        res = new Response('Internal Server Error', { status: 500 });
      }
    }
    res = withContextHeaders(res, c._headers);
    if (c.method === 'HEAD' && res.body) {
      res = new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    return res;
  }

  request(pathOrUrl, init) {
    const url = new URL(pathOrUrl, 'http://localhost');
    return this.fetch(new Request(url, init));
  }

  async listen(port = 3000, hostname, callback) {
    if (typeof hostname === 'function') {
      callback = hostname;
      hostname = undefined;
    }
    const { listen } = await import('./node.js');
    const server = await listen(this, port, hostname);
    if (callback) callback(server);
    return server;
  }
}

for (const m of METHODS) {
  App.prototype[m] = function (path, ...handlers) {
    return this.on(m, path, ...handlers);
  };
}

export const createApp = (options) => new App(options);
