// SPDX-License-Identifier: Apache-2.0
// The local adapter uses the same room authority as the hosted prototype.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { LobbyController, RoomController, MemoryStore, handleApi } from '../deploy/room.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['public/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['public/styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['public/app.mjs', 'text/javascript; charset=utf-8']],
  ['/network-coordinator.mjs', ['public/network-coordinator.mjs', 'text/javascript; charset=utf-8']],
  ['/shared/sim.mjs', ['shared/sim.mjs', 'text/javascript; charset=utf-8']],
  ['/agent-play.json', ['public/agent-play.json', 'application/json; charset=utf-8']],
]);

export function createApp() {
  const lobby = new LobbyController(new MemoryStore());
  const rooms = Array.from({ length: 4 }, () => new RoomController(new MemoryStore()));
  return async (request) => {
    const pathname = new URL(request.url).pathname;
    const api = await handleApi(request, { lobby, getRoom: (slot) => rooms[slot] });
    if (api) return api;
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    if (pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } });
    if (pathname === '/favicon.ico') return new Response(null, { status: 204 });
    const file = files.get(pathname);
    if (!file) return new Response('Not found', { status: 404 });
    const body = request.method === 'HEAD' ? null : await readFile(resolve(root, file[0]));
    return new Response(body, { headers: {
      'content-type': file[1],
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    } });
  };
}

export function createServer({ origin = process.env.PUBLIC_ORIGIN } = {}) {
  const app = createApp();
  return http.createServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of incoming) {
        length += chunk.length;
        if (length > 8192) {
          outgoing.writeHead(413, { 'content-type': 'application/json' });
          outgoing.end(JSON.stringify({ ok: false, error: 'request_too_large' }));
          return;
        }
        chunks.push(chunk);
      }
      const base = origin || `http://${incoming.headers.host || 'localhost'}`;
      const url = new URL(base);
      const relative = new URL(`http://local.invalid${incoming.url?.startsWith('/') ? incoming.url : '/'}`);
      url.pathname = relative.pathname;
      url.search = relative.search;
      // Direct Node hosts must not trust a caller-supplied Cloudflare IP header.
      const headers = { ...incoming.headers, 'cf-connecting-ip': incoming.socket.remoteAddress || 'local-shared' };
      const init = { method: incoming.method, headers };
      if (incoming.method !== 'GET' && incoming.method !== 'HEAD' && length) init.body = Buffer.concat(chunks);
      const response = await app(new Request(url, init));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      // Never log request cookies, commands, names or client tokens.
      console.error('request_failed', error?.name || 'Error');
      if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ ok: false, error: 'server_error' }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => console.log(`RTS-256 pre-alpha listening on http://${host}:${port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}
