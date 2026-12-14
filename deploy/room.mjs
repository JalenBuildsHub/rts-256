// SPDX-License-Identifier: Apache-2.0
// Platform-neutral, bounded room authority. The pure simulation has no I/O.
import { createMatch, enqueueCommand, step, snapshotFor } from '../shared/sim.mjs';

export const LIMITS = Object.freeze({
  rooms: 4,
  seats: 2,
  tickMs: 50,
  maxCatchupTicks: 40,
  maxRequestGapMs: 10_000,
  waitingMs: 120_000,
  matchMs: 480_000,
  leaseMs: 600_000,
  createCooldownMs: 60_000,
  maxBodyBytes: 4096,
});
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ACTIVE = new Set(['waiting', 'playing']);
const copy = (value) => value === undefined ? undefined : structuredClone(value);

export class MemoryStore {
  constructor() { this.values = new Map(); }
  get(key) { return copy(this.values.get(key)); }
  set(key, value) { this.values.set(key, copy(value)); }
  delete(key) { this.values.delete(key); }
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function newCode(slot) {
  return 'ABCD'[slot] + Array.from(randomBytes(7), (value) => CODE_ALPHABET[value % CODE_ALPHABET.length]).join('');
}

function newToken() {
  return Array.from(randomBytes(32), (value) => value.toString(16).padStart(2, '0')).join('');
}

function tokenEquals(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== 64 || right.length !== 64) return false;
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

const failure = (status, error, message, retryAfter) => ({
  status,
  body: { ok: false, error, message },
  ...(retryAfter ? { retryAfter } : {}),
});

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  return name.length >= 1 && name.length <= 24 && !/[\u0000-\u001f\u007f<>]/u.test(name) ? name : null;
}

export function normalizeCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[\s-]/g, '');
  return /^[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/.test(code) ? code : null;
}

export function cookieName(code) { return `rts_${code}`; }

function readToken(request, code) {
  for (const entry of (request.headers.get('cookie') || '').split(';')) {
    const [name, ...parts] = entry.trim().split('=');
    if (name === cookieName(code)) return parts.join('=');
  }
  return null;
}

function sessionCookie(request, code, token) {
  return `${cookieName(code)}=${token || ''}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${token ? 720 : 0}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}

/** A durable registry of exactly four fixed room slots. No player state lives here. */
export class LobbyController {
  constructor(store) { this.store = store; }

  reserve({ now, clientKey }) {
    const registry = this.store.get('registry') || { leases: [], creates: [] };
    registry.leases = registry.leases.filter((lease) => lease.expiresAt > now);
    registry.creates = registry.creates.filter((entry) => entry.until > now);
    const previous = registry.creates.find((entry) => entry.key === clientKey);
    if (previous) return failure(429, 'create_rate_limited', 'Please wait before creating another room.', Math.max(1, Math.ceil((previous.until - now) / 1000)));
    const slot = Array.from({ length: LIMITS.rooms }, (_, index) => index).find((index) => !registry.leases.some((lease) => lease.slot === index));
    if (slot === undefined) return failure(429, 'rooms_full', 'All four pre-alpha rooms are in use. Please try again later.', 30);
    // Rate records cannot grow beyond the bounded active admissions in one minute.
    if (registry.creates.length >= 128) return failure(429, 'create_rate_limited', 'Room creation is temporarily busy.', 60);
    const lease = { slot, code: newCode(slot), expiresAt: now + LIMITS.leaseMs };
    registry.leases.push(lease);
    registry.creates.push({ key: clientKey, until: now + LIMITS.createCooldownMs });
    this.store.set('registry', registry);
    return { status: 200, body: { ok: true, ...lease } };
  }

  release({ slot, code }) {
    const registry = this.store.get('registry');
    if (!registry) return { ok: true };
    const leases = registry.leases.filter((lease) => !(lease.slot === slot && lease.code === code));
    if (leases.length !== registry.leases.length) this.store.set('registry', { ...registry, leases });
    return { ok: true };
  }
}

/** One two-seat room. Only metadata survives a process/DO restart in this spike. */
export class RoomController {
  constructor(store) {
    this.store = store;
    this.meta = store.get('room') || null;
    this.sim = null;
    this.buckets = new Map();
    if (this.meta?.phase === 'waiting') this.sim = this.makeSimulation();
    if (this.meta?.phase === 'playing') {
      this.meta.phase = 'aborted';
      this.meta.terminalReason = 'server_restart';
      this.persist();
    }
  }

  persist() { this.store.set('room', this.meta); }

  makeSimulation() {
    return createMatch({
      seed: this.meta.seed,
      maxTicks: LIMITS.matchMs / LIMITS.tickMs,
      seats: [
        { id: 'p1', name: this.meta.seats[0].name, team: 1, bot: false },
        { id: 'p2', name: this.meta.seats[1]?.name || 'Waiting for opponent', team: 2, bot: false },
      ],
    });
  }

  initialize({ slot, code, name, token, now, expiresAt }) {
    if (this.meta && ACTIVE.has(this.meta.phase) && this.meta.expiresAt > now) return failure(409, 'room_in_use', 'This room is already occupied.');
    this.meta = {
      slot, code, seed: new DataView(randomBytes(4).buffer).getUint32(0),
      phase: 'waiting', createdAt: now, expiresAt,
      startedAt: null, lastAdvancedAt: null, lastRequestAt: now,
      seats: [{ id: 'p1', name, token }], terminalReason: null,
    };
    this.persist();
    this.sim = this.makeSimulation();
    this.buckets.clear();
    return this.response('p1');
  }

  // A token bucket per authenticated seat/action, plus a small unauthenticated gate.
  allow(key, now, rate = 10, burst = 12) {
    const previous = this.buckets.get(key) || { tokens: burst, at: now };
    const tokens = Math.min(burst, previous.tokens + Math.max(0, now - previous.at) * rate / 1000);
    this.buckets.set(key, { tokens: Math.max(0, tokens - 1), at: now });
    return tokens >= 1;
  }

  identify({ code, token, now }, { requireSeat = true } = {}) {
    if (!this.meta || this.meta.code !== code) return { failure: failure(404, 'room_not_found', 'That room code is unknown or has expired.') };
    const seat = this.meta.seats.find((entry) => tokenEquals(entry.token, token));
    if (!seat && !this.allow('guest', now, 5, 8)) return { failure: failure(429, 'rate_limited', 'Too many requests. Please wait a moment.', 1) };
    if (requireSeat && !seat) return { failure: failure(401, 'session_required', 'Join this room in this browser profile first.') };
    return { seat };
  }

  finish(phase, reason) {
    this.meta.phase = phase;
    this.meta.terminalReason = reason;
    this.persist();
  }

  advance(now) {
    if (this.meta.phase === 'waiting') {
      if (now - this.meta.createdAt >= LIMITS.waitingMs) this.finish('ended', 'waiting_timeout');
      return;
    }
    if (this.meta.phase !== 'playing') return;
    if (!this.sim) { this.finish('aborted', 'server_restart'); return; }
    if (now - this.meta.lastRequestAt > LIMITS.maxRequestGapMs) { this.finish('aborted', 'request_gap'); return; }
    const due = Math.max(0, Math.floor((now - this.meta.lastAdvancedAt) / LIMITS.tickMs));
    if (due * LIMITS.tickMs > LIMITS.maxRequestGapMs) { this.finish('aborted', 'server_backlog'); return; }
    const ticks = Math.min(due, LIMITS.maxCatchupTicks);
    if (ticks) {
      step(this.sim, ticks);
      this.meta.lastAdvancedAt += ticks * LIMITS.tickMs;
    }
    this.meta.lastRequestAt = now;
    if (this.sim.phase === 'finished') this.finish('ended', this.sim.result?.reason || 'finished');
    else if (now >= this.meta.startedAt + LIMITS.matchMs || now >= this.meta.expiresAt) this.finish('aborted', 'wall_time_limit');
  }

  response(playerId, extra = {}) {
    return {
      status: 200,
      body: {
        ok: true, code: this.meta.code, playerId, epoch: 1, phase: this.meta.phase,
        snapshot: this.sim ? snapshotFor(this.sim, playerId) : null,
        ...(this.meta.terminalReason ? { terminalReason: this.meta.terminalReason } : {}),
        ...extra,
      },
      ...(!ACTIVE.has(this.meta.phase) ? { release: { slot: this.meta.slot, code: this.meta.code } } : {}),
    };
  }

  join({ code, token, newToken: replacementToken, name, now }) {
    const identified = this.identify({ code, token, now }, { requireSeat: false });
    if (identified.failure) return identified.failure;
    if (identified.seat && !this.allow(`${identified.seat.id}:join`, now, 2, 4)) return failure(429, 'rate_limited', 'Please slow down join requests.', 1);
    // A stranger cannot keep a full match alive or advance its simulation.
    if (!identified.seat && this.meta.phase === 'playing') return failure(409, 'room_full', 'This pre-alpha room already has two players.');
    this.advance(now);
    // An existing cookie resumes its seat; joining never overwrites its ownership.
    if (identified.seat) return this.response(identified.seat.id, { resumed: true });
    if (!ACTIVE.has(this.meta.phase)) return failure(409, 'room_ended', 'This room has ended. Create a new room for another match.');
    if (this.meta.seats.length >= LIMITS.seats) return failure(409, 'room_full', 'This pre-alpha room already has two players.');
    this.meta.seats.push({ id: 'p2', name, token: replacementToken });
    this.meta.phase = 'playing';
    this.meta.startedAt = now;
    this.meta.lastAdvancedAt = now;
    this.meta.lastRequestAt = now;
    this.persist();
    this.sim = this.makeSimulation();
    return this.response('p2');
  }

  state({ code, token, now }) {
    const identified = this.identify({ code, token, now });
    if (identified.failure) return identified.failure;
    if (!this.allow(`${identified.seat.id}:state`, now)) return failure(429, 'rate_limited', 'Please slow down state requests.', 1);
    this.advance(now);
    return this.response(identified.seat.id);
  }

  command({ code, token, now, protocol, epoch, seq, command }) {
    const identified = this.identify({ code, token, now });
    if (identified.failure) return identified.failure;
    if (!this.allow(`${identified.seat.id}:command`, now, 10, 16)) return failure(429, 'rate_limited', 'Please slow down commands.', 1);
    if (protocol !== 1 || epoch !== 1) return failure(400, 'protocol_mismatch', 'Refresh the game to use the current protocol.');
    if (!Number.isSafeInteger(seq) || seq < 1 || !command || typeof command !== 'object' || Array.isArray(command)) return failure(400, 'invalid_command', 'A command and positive sequence number are required.');
    this.advance(now);
    if (this.meta.phase !== 'playing') return failure(409, this.meta.phase === 'waiting' ? 'room_waiting' : 'room_ended', this.meta.phase === 'waiting' ? 'Wait for a second player to join.' : 'This match has ended.');
    const result = enqueueCommand(this.sim, { playerId: identified.seat.id, seq, executeTick: this.sim.tick + 1, command });
    if (!result.ok) return failure(400, result.error || 'command_rejected', 'The server rejected this command.');
    return this.response(identified.seat.id, { accepted: true, seq });
  }

  leave({ code, token, now }) {
    const identified = this.identify({ code, token, now });
    if (identified.failure) return identified.failure;
    if (ACTIVE.has(this.meta.phase)) this.finish('ended', 'player_left');
    return this.response(identified.seat.id, { left: true });
  }
}

function jsonResponse(result, cookie) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (result.retryAfter) headers.set('retry-after', String(result.retryAfter));
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(JSON.stringify(result.body), { status: result.status || 200, headers });
}

async function readJson(request) {
  const type = request.headers.get('content-type') || '';
  if (!/^application\/json(?:\s*;|$)/i.test(type)) return { failure: failure(415, 'json_required', 'Send application/json.') };
  const declared = request.headers.get('content-length');
  if (declared && Number(declared) > LIMITS.maxBodyBytes) return { failure: failure(413, 'request_too_large', 'The request body is too large.') };
  const reader = request.body?.getReader();
  if (!reader) return { failure: failure(400, 'invalid_json', 'A JSON object is required.') };
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > LIMITS.maxBodyBytes) {
      await reader.cancel();
      return { failure: failure(413, 'request_too_large', 'The request body is too large.') };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('object_required');
    return { body };
  } catch { return { failure: failure(400, 'invalid_json', 'A valid JSON object is required.') }; }
}

async function sourceKey(request) {
  // Only Cloudflare supplies a trustworthy CF-Connecting-IP. Local hosting shares
  // the fallback bucket unless its adapter sets this from a trusted socket address.
  const address = request.headers.get('cf-connecting-ip') || 'local-shared';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}

/** Returns null for a non-API path so the host can serve an explicit asset list. */
export async function handleApi(request, { lobby, getRoom, now: clock = () => Date.now() }) {
  const url = new URL(request.url);
  if (url.pathname === '/health') {
    if (request.method !== 'GET') return jsonResponse(failure(405, 'method_not_allowed', 'Use GET.'));
    return jsonResponse({ body: { ok: true, service: 'rts-256-prealpha', protocol: 1, maxRooms: 4, seatsPerRoom: 2 } });
  }
  if (!url.pathname.startsWith('/api/')) return null;
  if (!['/api/create', '/api/join', '/api/state', '/api/command', '/api/leave'].includes(url.pathname)) return jsonResponse(failure(404, 'not_found', 'Unknown API endpoint.'));
  const isState = url.pathname === '/api/state';
  if (request.method !== (isState ? 'GET' : 'POST')) return jsonResponse(failure(405, 'method_not_allowed', `Use ${isState ? 'GET' : 'POST'}.`));
  const origin = request.headers.get('origin');
  if ((origin && origin !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site') return jsonResponse(failure(403, 'origin_rejected', 'This API only accepts same-origin browser requests.'));
  const parsed = isState ? { body: { code: url.searchParams.get('code') } } : await readJson(request);
  if (parsed.failure) return jsonResponse(parsed.failure);
  const body = parsed.body;
  const now = clock();
  if (url.pathname === '/api/create') {
    const name = cleanName(body.name);
    if (!name) return jsonResponse(failure(400, 'invalid_name', 'Choose a name of 1–24 characters without markup or control characters.'));
    const reserved = await lobby.reserve({ now, clientKey: await sourceKey(request) });
    if (!reserved.body.ok) return jsonResponse(reserved);
    const { slot, code, expiresAt } = reserved.body;
    const token = newToken();
    try {
      const result = await getRoom(slot).initialize({ slot, code, name, token, now, expiresAt });
      if (!result.body.ok) await lobby.release({ slot, code });
      return jsonResponse(result, result.body.ok ? sessionCookie(request, code, token) : undefined);
    } catch (error) {
      await lobby.release({ slot, code });
      throw error;
    }
  }
  const code = normalizeCode(body.code);
  if (!code) return jsonResponse(failure(400, 'invalid_code', 'Use the eight-character room code.'));
  const slot = 'ABCD'.indexOf(code[0]);
  const room = getRoom(slot);
  const token = readToken(request, code);
  let result;
  let cookie;
  if (url.pathname === '/api/join') {
    const name = cleanName(body.name);
    if (!name) return jsonResponse(failure(400, 'invalid_name', 'Choose a name of 1–24 characters without markup or control characters.'));
    const replacementToken = newToken();
    result = await room.join({ code, token, newToken: replacementToken, name, now });
    if (result.body.ok && !result.body.resumed) cookie = sessionCookie(request, code, replacementToken);
  } else if (url.pathname === '/api/state') {
    result = await room.state({ code, token, now });
  } else if (url.pathname === '/api/command') {
    result = await room.command({ code, token, now, protocol: body.protocol, epoch: body.epoch, seq: body.seq, command: body.command });
  } else {
    result = await room.leave({ code, token, now });
    if (result.body.ok) cookie = sessionCookie(request, code, null);
  }
  if (result.release) await lobby.release(result.release);
  return jsonResponse(result, cookie);
}
