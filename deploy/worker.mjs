// SPDX-License-Identifier: Apache-2.0
import { DurableObject } from 'cloudflare:workers';
import { LobbyController, RoomController, handleApi } from './room.mjs';
import ASSETS from './assets.mjs';

// A tiny synchronous adapter keeps portable room logic free of platform imports.
// SQLite stores room/session metadata and the four-slot registry, not match ticks.
class SQLiteStore {
  constructor(sql) {
    this.sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS room_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  get(key) {
    const rows = this.sql.exec('SELECT value FROM room_kv WHERE key = ?', key).toArray();
    return rows.length ? JSON.parse(rows[0].value) : undefined;
  }
  set(key, value) {
    this.sql.exec('INSERT INTO room_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }
  delete(key) { this.sql.exec('DELETE FROM room_kv WHERE key = ?', key); }
}

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.controller = new LobbyController(new SQLiteStore(ctx.storage.sql)); });
  }
  async reserve(input) { return this.controller.reserve(input); }
  async release(input) { return this.controller.release(input); }
}

export class Match extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.controller = new RoomController(new SQLiteStore(ctx.storage.sql)); });
  }
  async initialize(input) { return this.controller.initialize(input); }
  async join(input) { return this.controller.join(input); }
  async state(input) { return this.controller.state(input); }
  async command(input) { return this.controller.command(input); }
  async leave(input) { return this.controller.leave(input); }
}

function assetResponse(request) {
  const pathname = new URL(request.url).pathname;
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  if (pathname === '/favicon.ico') return new Response(null, { status: 204 });
  if (pathname === '/robots.txt') return new Response(request.method === 'HEAD' ? null : 'User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const asset = Object.hasOwn(ASSETS, pathname) ? ASSETS[pathname] : null;
  if (!asset) return new Response('Not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : asset.body, {
    headers: {
      'content-type': asset.contentType,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    },
  });
}

export default {
  async fetch(request, env) {
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/health' || pathname.startsWith('/api/')) {
        const response = await handleApi(request, {
          lobby: env.LOBBY.getByName('lobby-v1'),
          getRoom: (slot) => env.MATCHES.getByName(`slot-${slot}`),
        });
        if (response) return response;
      }
      return assetResponse(request);
    } catch {
      // Guest names, cookies, commands and raw request bodies are never logged.
      return Response.json({ ok: false, error: 'server_error', message: 'The pre-alpha service encountered an error. Please retry.' }, {
        status: 500,
        headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
      });
    }
  },
};
