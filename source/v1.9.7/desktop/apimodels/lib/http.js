'use strict';

/**
 * Minimal HTTP helpers for the APIModels signup lane.
 *
 * Everything works on Node 18+ with no npm packages:
 *   - direct requests go through global fetch
 *   - proxied requests tunnel HTTPS through an HTTP/HTTPS CONNECT proxy
 *     (credentials and TLS-to-proxy are handled here)
 *   - startRelay() exposes a plain loopback CONNECT relay so Chrome/Edge can
 *     use the same credentialed/TLS exit via --proxy-server
 */

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const zlib = require('node:zlib');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseProxy(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  let parsed;
  try {
    parsed = new URL(hasScheme ? value : `http://${value}`);
  } catch {
    throw new Error(`invalid proxy URL: ${value.replace(/\/\/[^/@]+@/, '//***@')}`);
  }
  const scheme = (parsed.protocol || 'http:').replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error(`unsupported proxy scheme: ${scheme}`);
  }
  return {
    scheme,
    host: parsed.hostname,
    port: Number(parsed.port || (scheme === 'https' ? 443 : 80)),
    username: decodeURIComponent(parsed.username || ''),
    password: decodeURIComponent(parsed.password || ''),
  };
}

function proxyAuthHeader(proxy) {
  if (!proxy.username) return null;
  const token = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
  return `Basic ${token}`;
}

function waitForConnect(socket, event, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`${event} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onError = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    socket.once('error', onError);
    socket.once(event, () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

async function connectProxy(proxy, timeoutMs = 20000) {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);
  await waitForConnect(socket, 'connect', timeoutMs);
  if (proxy.scheme === 'https') {
    const secured = tls.connect({
      socket,
      servername: proxy.host,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
    });
    await waitForConnect(secured, 'secureConnect', timeoutMs);
    return secured;
  }
  return socket;
}

/**
 * Open a raw TCP tunnel to targetHost:targetPort through the proxy.
 * The returned socket is not yet TLS-wrapped: the caller decides whether to
 * wrap it in target TLS (our own HTTPS requests) or hand it to Chrome as-is.
 */
async function connectTunnelRaw(proxy, targetHost, targetPort, timeoutMs = 25000) {
  let socket;
  try {
    socket = await connectProxy(proxy, timeoutMs);
    socket.setTimeout(timeoutMs);
    const authority = `${targetHost.includes(':') ? `[${targetHost}]` : targetHost}:${targetPort}`;
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: Keep-Alive',
    ];
    const auth = proxyAuthHeader(proxy);
    if (auth) lines.push(`Proxy-Authorization: ${auth}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    const head = await new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end >= 0) {
          cleanup();
          resolve(buffer.subarray(0, end).toString('latin1'));
        } else if (buffer.length > 16384) {
          cleanup();
          reject(new Error('proxy CONNECT answer was too large'));
        }
      };
      const onError = (err) => { cleanup(); reject(err); };
      const onTimeout = () => { cleanup(); reject(new Error('proxy CONNECT timed out')); };
      const onClose = () => { cleanup(); reject(new Error('proxy closed before CONNECT answer')); };
      const cleanup = () => {
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        socket.removeListener('timeout', onTimeout);
        socket.removeListener('close', onClose);
      };
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('timeout', onTimeout);
      socket.once('close', onClose);
    });

    const statusLine = head.split('\r\n', 1)[0] || '';
    const parts = statusLine.split(' ');
    if (parts.length < 2 || parts[1] !== '200') {
      throw new Error(`proxy refused CONNECT: ${statusLine.slice(0, 90)}`);
    }
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    if (socket) {
      try { socket.destroy(); } catch { /* already gone */ }
    }
    throw error;
  }
}

async function connectTunnelTls(proxy, targetHost, targetPort, timeoutMs = 25000) {
  const raw = await connectTunnelRaw(proxy, targetHost, targetPort, timeoutMs);
  try {
    const secured = tls.connect({
      socket: raw,
      servername: targetHost,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
    });
    await waitForConnect(secured, 'secureConnect', timeoutMs);
    return secured;
  } catch (error) {
    try { raw.destroy(); } catch { /* already gone */ }
    throw error;
  }
}

function decodeBody(buffer, encoding) {
  const value = String(encoding || '').toLowerCase();
  try {
    if (value.includes('gzip')) return zlib.gunzipSync(buffer);
    if (value.includes('deflate')) return zlib.inflateSync(buffer);
    if (value.includes('br')) return zlib.brotliDecompressSync(buffer);
  } catch {
    /* fall through to raw bytes */
  }
  return buffer;
}

function normalizeHeaders(raw, bodyBuffer, statusCode) {
  const headers = {};
  for (const [key, value] of Object.entries(raw || {})) {
    headers[String(key).toLowerCase()] = value;
  }
  const setCookies = Array.isArray(headers['set-cookie'])
    ? headers['set-cookie']
    : headers['set-cookie'] ? [headers['set-cookie']] : [];
  return {
    status: Number(statusCode || headers[':status'] || headers.status || 0),
    headers,
    setCookies,
    text: decodeBody(bodyBuffer, headers['content-encoding']).toString('utf8'),
  };
}

function withJson(result) {
  let json = null;
  if (result.text) {
    try { json = JSON.parse(result.text); } catch { /* non-json body */ }
  }
  return { ...result, json };
}

async function requestDirect(url, { method = 'GET', headers = {}, body, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'accept-encoding': 'identity',
        ...headers,
      },
      body: body === undefined || body === null ? undefined : body,
      signal: controller.signal,
      redirect: 'manual',
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    const headerObject = {};
    for (const [key, value] of res.headers.entries()) headerObject[key.toLowerCase()] = value;
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : headerObject['set-cookie'] ? [headerObject['set-cookie']] : [];
    const text = decodeBody(buffer, headerObject['content-encoding']).toString('utf8');
    return withJson({ status: res.status, headers: headerObject, setCookies, text });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function requestProxied(url, { method = 'GET', headers = {}, body, proxy, timeoutMs = 30000 } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:') {
    throw new Error(`proxied requests support https only: ${url}`);
  }
  const host = target.hostname;
  const port = Number(target.port || 443);
  const socket = await connectTunnelTls(proxy, host, port, timeoutMs);
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null
      ? null
      : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const merged = {
      host: target.host,
      'accept-encoding': 'identity',
      connection: 'close',
      ...headers,
    };
    if (payload) merged['content-length'] = payload.length;
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket.destroy(); } catch { /* already gone */ }
      fn(value);
    };
    const req = http.request({
      host,
      port,
      method,
      path: `${target.pathname}${target.search}`,
      headers: merged,
      createConnection: () => socket,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const result = normalizeHeaders(res.headers, Buffer.concat(chunks), res.statusCode);
        finish(resolve, withJson(result));
      });
      res.on('error', (error) => finish(reject, error));
    });
    timer = setTimeout(() => {
      const error = new Error(`request timed out after ${timeoutMs}ms`);
      req.destroy(error);
      finish(reject, error);
    }, timeoutMs);
    req.on('error', (error) => finish(reject, error));
    socket.once('error', (error) => finish(reject, error));
    if (payload) req.write(payload);
    req.end();
  });
}

async function request(url, options = {}) {
  const proxy = options.proxy ? parseProxy(options.proxy) : null;
  const result = proxy
    ? await requestProxied(url, { ...options, proxy })
    : await requestDirect(url, options);
  if (result.status === 0) throw new Error(`no HTTP status from ${url}`);
  return result;
}

class CookieJar {
  constructor() {
    this.store = new Map();
  }

  absorb(result) {
    for (const raw of result.setCookies || []) {
      const pair = String(raw).split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      this.store.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  header() {
    return [...this.store.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
  }
}

/**
 * Loopback plain-HTTP CONNECT relay for Chrome. Returns null when no proxy is
 * configured; otherwise { url, close }.
 */
async function startRelay(proxyRaw) {
  const proxy = parseProxy(proxyRaw);
  if (!proxy) return null;
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let head = Buffer.alloc(0);
    const onData = async (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > 65536) client.destroy();
        return;
      }
      client.removeListener('data', onData);
      const text = head.subarray(0, end).toString('latin1');
      const first = text.split('\r\n', 1)[0] || '';
      const parts = first.split(' ');
      if (parts.length < 2 || parts[0].toUpperCase() !== 'CONNECT') {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const target = parts[1];
      const at = target.lastIndexOf(':');
      const host = target.slice(0, at).replace(/^\[|\]$/g, '');
      const port = Number(target.slice(at + 1));
      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
        client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      let upstream;
      try {
        upstream = await connectTunnelRaw(proxy, host, port, 25000);
      } catch {
        client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => {});
      if (head.length > end + 4) upstream.write(head.subarray(end + 4));
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(upstream);
      upstream.pipe(client);
    };
    client.on('data', onData);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      for (const socket of sockets) {
        try { socket.destroy(); } catch { /* gone */ }
      }
      try { server.close(); } catch { /* gone */ }
    },
  };
}

module.exports = {
  sleep,
  parseProxy,
  request,
  CookieJar,
  startRelay,
};
