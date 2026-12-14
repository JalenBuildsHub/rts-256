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
  claimMs: 5_000,
  cancellationRecords: 64,
  createCooldownMs: 60_000,
  searchRate: 1,
  searchBurst: 4,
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

function admissionOptions(input, { withVisibility = false } = {}) {
  const participantKind = input.participantKind === undefined ? 'human' : input.participantKind;
  // Old clients have no agent labels or toggle. Only an explicit opt-in enables
  // agents; the new UI supplies true for its default-ON preference.
  const allowAgents = input.allowAgents === undefined ? false : input.allowAgents;
  const visibility = input.visibility === undefined ? 'private' : input.visibility;
  if (!['human', 'agent'].includes(participantKind)) return { failure: failure(400, 'invalid_participant_kind', 'Declare human or agent participation.') };
  if (typeof allowAgents !== 'boolean') return { failure: failure(400, 'invalid_agent_policy', 'allowAgents must be a boolean.') };
  if (withVisibility && !['private', 'public'].includes(visibility)) return { failure: failure(400, 'invalid_visibility', 'Choose private or public visibility.') };
  if (participantKind === 'agent' && !allowAgents) return { failure: failure(403, 'agent_not_allowed', 'Agents must explicitly opt in to agent-enabled play.') };
  return { participantKind, allowAgents, ...(withVisibility ? { visibility } : {}) };
}

function policyFailure({ participantKind, allowAgents }, roomAllowsAgents) {
  if (participantKind === 'agent' && (!allowAgents || !roomAllowsAgents)) return failure(403, 'agent_not_allowed', 'This room does not allow agents.');
  if (!allowAgents && roomAllowsAgents) return failure(409, 'agent_policy_mismatch', 'Your Allow agents setting is OFF, but this room allows agents. Choose a compatible room.');
  return null;
}

const searchRetry = () => failure(409, 'search_retry', 'The waiting seat changed or its claim expired. Search again with the same settings.', 1);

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

function sessionCodes(request) {
  return (request.headers.get('cookie') || '').split(';').map((entry) => {
    const name = entry.trim().split('=')[0];
    return name.startsWith('rts_') ? normalizeCode(name.slice(4)) : null;
  }).filter(Boolean).slice(-32);
}

function sessionCookie(request, code, token) {
  return `${cookieName(code)}=${token || ''}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${token ? 720 : 0}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}

/** A durable registry of exactly four fixed room slots. No player state lives here. */
export class LobbyController {
  constructor(store) { this.store = store; }

  registry(now) {
    const saved = this.store.get('registry') || {};
    const leases = (saved.leases || []).filter((lease) => lease.expiresAt > now &&
      !(lease.phase === 'allocating' && lease.claim?.expiresAt <= now)).map((lease) => ({
      ...lease,
      visibility: lease.visibility === 'public' ? 'public' : 'private',
      allowAgents: lease.allowAgents === true,
      claim: lease.claim?.expiresAt > now ? lease.claim : null,
    }));
    return { leases, creates: (saved.creates || []).filter((entry) => entry.until > now), searches: (saved.searches || []).filter((entry) => entry.until > now) };
  }

  expiredWaiting({ now }) {
    // A registry update can fail after a room has already started. Its cached
    // waiting deadline alone is never sufficient authority to free that slot.
    return this.registry(now).leases.filter((lease) => lease.phase === 'waiting' && lease.waitingUntil <= now)
      .map(({ slot, code }) => ({ slot, code }));
  }

  allocate(registry, { now, clientKey, visibility, allowAgents, participantKind }) {
    const previous = registry.creates.find((entry) => entry.key === clientKey);
    if (previous) return failure(429, 'create_rate_limited', 'Please wait before creating another room.', Math.max(1, Math.ceil((previous.until - now) / 1000)));
    const slot = Array.from({ length: LIMITS.rooms }, (_, index) => index).find((index) => !registry.leases.some((lease) => lease.slot === index));
    if (slot === undefined) return failure(429, 'rooms_full', 'All four pre-alpha rooms are in use. Please try again later.', 30);
    // Rate records cannot grow beyond the bounded active admissions in one minute.
    if (registry.creates.length >= 128) return failure(429, 'create_rate_limited', 'Room creation is temporarily busy.', 60);
    const lease = {
      slot, code: newCode(slot), expiresAt: now + LIMITS.leaseMs,
      createdAt: now, waitingUntil: now + LIMITS.waitingMs,
      visibility, allowAgents, ownerKind: participantKind, phase: 'allocating',
      claim: { id: newToken(), expiresAt: now + LIMITS.claimMs },
    };
    registry.leases.push(lease);
    registry.creates.push({ key: clientKey, until: now + LIMITS.createCooldownMs });
    this.store.set('registry', registry);
    return { status: 200, body: { ok: true, ...lease } };
  }

  reserve({ now, clientKey, ...input }) {
    const options = admissionOptions(input, { withVisibility: true });
    if (options.failure) return options.failure;
    return this.allocate(this.registry(now), { now, clientKey, ...options });
  }

  search({ now, clientKey, sessionCodes: codes = [], ...input }) {
    const options = admissionOptions(input);
    if (options.failure) return options.failure;
    const registry = this.registry(now);
    let rate = registry.searches.find((entry) => entry.key === clientKey);
    if (!rate) {
      if (registry.searches.length >= 128) return failure(429, 'search_rate_limited', 'Search is temporarily busy. Please wait.', 1);
      rate = { key: clientKey, tokens: LIMITS.searchBurst, at: now, until: now + 60_000 };
      registry.searches.push(rate);
    }
    rate.tokens = Math.min(LIMITS.searchBurst, rate.tokens + Math.max(0, now - rate.at) * LIMITS.searchRate / 1000);
    rate.at = now;
    rate.until = now + 60_000;
    if (rate.tokens < 1) {
      this.store.set('registry', registry);
      return failure(429, 'search_rate_limited', 'Please slow down searches; keep your current settings.', 1);
    }
    rate.tokens--;
    // A repeated search with an existing public-room cookie resumes that seat;
    // it cannot quietly acquire its own opposing seat or change its identity.
    const owned = registry.leases.find((lease) => lease.visibility === 'public' && codes.includes(lease.code));
    if (owned) {
      this.store.set('registry', registry);
      return { status: 200, body: { ok: true, action: 'resume', slot: owned.slot, code: owned.code } };
    }
    const lease = registry.leases.find((entry) => entry.visibility === 'public' && entry.phase === 'waiting' && entry.waitingUntil > now && !entry.claim &&
      !policyFailure(options, entry.allowAgents));
    if (lease) {
      lease.claim = { id: newToken(), expiresAt: Math.min(now + LIMITS.claimMs, lease.waitingUntil) };
      this.store.set('registry', registry);
      return { status: 200, body: { ok: true, action: 'join', ...lease } };
    }
    this.store.set('registry', registry);
    const reserved = this.allocate(registry, { now, clientKey, ...options, visibility: 'public' });
    if (reserved.body.ok) reserved.body.action = 'create';
    return reserved;
  }

  publish({ slot, code, claimId, now }) {
    const registry = this.registry(now);
    const lease = registry.leases.find((entry) => entry.slot === slot && entry.code === code);
    if (!lease || lease.phase !== 'allocating' || lease.claim?.id !== claimId) return { ok: false };
    lease.phase = 'waiting';
    lease.claim = null;
    this.store.set('registry', registry);
    return { ok: true };
  }

  settle({ slot, code, claimId, phase = 'waiting', now }) {
    const registry = this.registry(now);
    const lease = registry.leases.find((entry) => entry.slot === slot && entry.code === code);
    // An expired operation cannot clear or settle a replacement claim.
    if (!lease || lease.claim?.id !== claimId) return { ok: false };
    lease.claim = null;
    lease.phase = phase;
    if (!ACTIVE.has(phase)) registry.leases = registry.leases.filter((entry) => entry !== lease);
    this.store.set('registry', registry);
    return { ok: true };
  }

  markPlaying({ slot, code, now }) {
    const registry = this.registry(now);
    const lease = registry.leases.find((entry) => entry.slot === slot && entry.code === code);
    if (lease) { lease.phase = 'playing'; lease.claim = null; this.store.set('registry', registry); }
    return { ok: true };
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
    if (this.meta) {
      this.meta.allowAgents = this.meta.allowAgents === true;
      this.meta.visibility = this.meta.visibility === 'public' ? 'public' : 'private';
      for (const seat of this.meta.seats) {
        seat.participantKind = seat.participantKind === 'agent' ? 'agent' : 'human';
        seat.allowAgents = seat.allowAgents === true;
      }
      this.persist();
    }
    if (this.meta?.phase === 'waiting') this.sim = this.makeSimulation();
    if (this.meta?.phase === 'playing') {
      this.meta.phase = 'aborted';
      this.meta.terminalReason = 'server_restart';
      this.persist();
    }
  }

  persist() { this.store.set('room', this.meta); }

  admissionFences(now) {
    const saved = this.store.get('admission_fences') || { cancelled: [], blockedUntil: 0 };
    const cancelled = saved.cancelled.filter((entry) => entry.expiresAt > now);
    const blockedUntil = saved.blockedUntil > now ? saved.blockedUntil : 0;
    const fences = { cancelled, blockedUntil };
    if (cancelled.length !== saved.cancelled.length || blockedUntil !== saved.blockedUntil) this.store.set('admission_fences', fences);
    return fences;
  }

  admissionCancelled(token, now) {
    const fences = this.admissionFences(now);
    return fences.blockedUntil > now || fences.cancelled.some((entry) => tokenEquals(entry.token, token));
  }

  cancelAdmission({ slot, code, token, expiresAt, claimId, now }) {
    if (!/^[a-f0-9]{64}$/.test(token || '') || !Number.isSafeInteger(expiresAt)) return { ok: false, fenced: false };
    // Persist before inspecting ownership. If the original RPC has not executed
    // yet, this tombstone prevents it from creating a seat after cleanup returns.
    const fences = this.admissionFences(now);
    if (expiresAt > now && !fences.cancelled.some((entry) => tokenEquals(entry.token, token))) {
      if (fences.cancelled.length < LIMITS.cancellationRecords) fences.cancelled.push({ token, expiresAt });
      else fences.blockedUntil = Math.max(fences.blockedUntil, expiresAt);
      this.store.set('admission_fences', fences);
    }
    if (!this.meta || this.meta.code !== code) return { ok: true, fenced: true, phase: null, release: { slot, code } };
    if (this.meta.joinClaim?.id === claimId) this.meta.joinClaim = null;
    const seat = this.meta.seats.find((entry) => tokenEquals(entry.token, token));
    if (seat && ACTIVE.has(this.meta.phase)) this.finish('aborted', 'admission_failed');
    else this.persist();
    return {
      ok: true, fenced: true, phase: this.meta.phase,
      ...(!ACTIVE.has(this.meta.phase) ? { release: { slot, code } } : {}),
    };
  }

  expireWaiting({ slot, code, now }) {
    if (!this.meta || this.meta.code !== code) return { phase: null, release: { slot, code } };
    if (this.meta.phase === 'waiting') this.advance(now);
    return {
      phase: this.meta.phase,
      ...(!ACTIVE.has(this.meta.phase) ? { release: { slot, code } } : {}),
    };
  }

  makeSimulation() {
    return createMatch({
      seed: this.meta.seed,
      maxTicks: LIMITS.matchMs / LIMITS.tickMs,
      seats: [
        { id: 'p1', name: this.meta.seats[0].name, team: 1, bot: false, participantKind: this.meta.seats[0].participantKind },
        { id: 'p2', name: this.meta.seats[1]?.name || 'Waiting for opponent', team: 2, bot: false, participantKind: this.meta.seats[1]?.participantKind ?? 'human' },
      ],
    });
  }

  initialize({ slot, code, name, token, now, expiresAt, claim, ...input }) {
    const options = admissionOptions(input, { withVisibility: true });
    if (options.failure) return options.failure;
    if (!claim || !/^[a-f0-9]{64}$/.test(claim.id) || !Number.isSafeInteger(claim.expiresAt) || claim.expiresAt <= now) return searchRetry();
    if (this.admissionCancelled(token, now)) return searchRetry();
    if (this.meta?.phase === 'waiting' && this.meta.allocationPending && this.meta.allocationExpiresAt <= now) this.finish('aborted', 'allocation_expired');
    if (this.meta?.phase === 'waiting' && now - this.meta.createdAt >= LIMITS.waitingMs) this.finish('ended', 'waiting_timeout');
    if (this.meta && ACTIVE.has(this.meta.phase) && this.meta.expiresAt > now) return failure(409, 'room_in_use', 'This room is already occupied.');
    this.meta = {
      slot, code, seed: new DataView(randomBytes(4).buffer).getUint32(0),
      phase: 'waiting', createdAt: now, expiresAt,
      allowAgents: options.allowAgents, visibility: options.visibility,
      allocationId: claim.id, allocationPending: true, allocationExpiresAt: claim.expiresAt, joinClaim: null,
      startedAt: null, lastAdvancedAt: null, lastRequestAt: now,
      seats: [{ id: 'p1', name, token, participantKind: options.participantKind, allowAgents: options.allowAgents }], terminalReason: null,
    };
    this.persist();
    this.sim = this.makeSimulation();
    this.buckets.clear();
    return this.response('p1');
  }

  confirmAllocation({ code, claimId, now }) {
    if (!this.meta || this.meta.code !== code || this.meta.allocationId !== claimId || !this.meta.allocationPending || this.meta.allocationExpiresAt <= now || this.meta.phase !== 'waiting') return searchRetry();
    this.meta.allocationPending = false;
    this.persist();
    return this.response('p1');
  }

  abortAllocation({ code, claimId }) {
    if (this.meta?.code === code && this.meta.allocationId === claimId && this.meta.phase === 'waiting' && this.meta.seats.length === 1) this.finish('aborted', 'allocation_expired');
    return { ok: true };
  }

  claimSeat({ code, claim, now, ...input }) {
    const options = admissionOptions(input);
    if (options.failure) return options.failure;
    if (!this.meta || this.meta.code !== code) return { ...searchRetry(), leasePhase: 'ended' };
    if (this.meta.phase === 'waiting') this.advance(now);
    if (this.meta.visibility !== 'public' || this.meta.phase !== 'waiting' || this.meta.seats.length !== 1) return { ...searchRetry(), leasePhase: this.meta.phase };
    if (this.meta.allocationPending) return searchRetry();
    const rejected = policyFailure(options, this.meta.allowAgents);
    if (rejected) return rejected;
    if (!claim || !/^[a-f0-9]{64}$/.test(claim.id) || !Number.isSafeInteger(claim.expiresAt) || claim.expiresAt <= now) return searchRetry();
    if (this.meta.joinClaim?.expiresAt > now && this.meta.joinClaim.id !== claim.id) return searchRetry();
    this.meta.joinClaim = { ...claim };
    this.persist();
    return { status: 200, body: { ok: true } };
  }

  cancelClaim({ code, claimId }) {
    if (this.meta?.code === code && this.meta.joinClaim?.id === claimId) {
      this.meta.joinClaim = null;
      this.persist();
    }
    return { ok: true };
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
      if (this.meta.allocationPending && this.meta.allocationExpiresAt <= now) this.finish('aborted', 'allocation_expired');
      else if (now - this.meta.createdAt >= LIMITS.waitingMs) this.finish('ended', 'waiting_timeout');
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
        occupiedSeats: this.meta.seats.length,
        allowAgents: this.meta.allowAgents, visibility: this.meta.visibility,
        participantKind: this.meta.seats.find((seat) => seat.id === playerId)?.participantKind,
        snapshot: this.sim ? snapshotFor(this.sim, playerId) : null,
        ...(this.meta.terminalReason ? { terminalReason: this.meta.terminalReason } : {}),
        ...extra,
      },
      ...(!ACTIVE.has(this.meta.phase) ? { release: { slot: this.meta.slot, code: this.meta.code } } : {}),
    };
  }

  join({ code, token, newToken: replacementToken, name, now, claim, admissionExpiresAt = claim?.expiresAt, resumeOnly = false, ...input }) {
    const options = admissionOptions(input);
    if (options.failure) return options.failure;
    const identified = this.identify({ code, token, now }, { requireSeat: resumeOnly });
    if (identified.failure) return identified.failure;
    if (identified.seat && identified.seat.participantKind !== options.participantKind) return failure(409, 'participant_kind_mismatch', 'This session already has a fixed participant kind. Resume with the same declaration.');
    const rejected = policyFailure(options, this.meta.allowAgents);
    if (rejected) return rejected;
    if (identified.seat && !this.allow(`${identified.seat.id}:join`, now, 2, 4)) return failure(429, 'rate_limited', 'Please slow down join requests.', 1);
    // A stranger cannot keep a full match alive or advance its simulation.
    if (!identified.seat && this.meta.phase === 'playing') return failure(409, 'room_full', 'This pre-alpha room already has two players.');
    this.advance(now);
    // An existing cookie resumes its seat; joining never overwrites its ownership.
    if (identified.seat) return this.response(identified.seat.id, { resumed: true });
    if (!ACTIVE.has(this.meta.phase)) return failure(409, 'room_ended', 'This room has ended. Create a new room for another match.');
    if (this.meta.allocationPending) return searchRetry();
    if (this.meta.seats.length >= LIMITS.seats) return failure(409, 'room_full', 'This pre-alpha room already has two players.');
    if (!Number.isSafeInteger(admissionExpiresAt) || admissionExpiresAt <= now || this.admissionCancelled(replacementToken, now)) return searchRetry();
    if (claim) {
      // Check both the short deadline and the room's persisted claim identity.
      // A late RPC cannot use a prior reservation after another search replaces it.
      if (this.meta.visibility !== 'public' || claim.expiresAt <= now || this.meta.joinClaim?.id !== claim.id || this.meta.joinClaim.expiresAt !== claim.expiresAt) return searchRetry();
    } else if (this.meta.joinClaim?.expiresAt > now) return searchRetry();
    this.meta.seats.push({ id: 'p2', name, token: replacementToken, participantKind: options.participantKind, allowAgents: options.allowAgents });
    this.meta.joinClaim = null;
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

async function bestEffort(operation) {
  try { return await operation(); } catch { return null; }
}

async function reapWaiting({ lobby, getRoom, clock }) {
  const expired = await lobby.expiredWaiting({ now: clock() });
  for (const entry of expired.slice(0, LIMITS.rooms)) {
    const observed = await bestEffort(() => getRoom(entry.slot).expireWaiting({ ...entry, now: clock() }));
    if (observed?.release) await bestEffort(() => lobby.release(observed.release));
    else if (observed?.phase === 'playing') await bestEffort(() => lobby.markPlaying({ ...entry, now: clock() }));
  }
}

async function cancelAttempt({ room, lobby, slot, code, token, expiresAt, claimId, clock }) {
  const cancelled = await bestEffort(() => room.cancelAdmission({ slot, code, token, expiresAt, claimId, now: clock() }));
  // Without an acknowledged fence, keep the lease/claim until its deadline;
  // never advertise a free seat while the earlier admission could still commit.
  if (!cancelled?.fenced) return false;
  if (cancelled.release) await bestEffort(() => lobby.release(cancelled.release));
  else if (claimId) await bestEffort(() => lobby.settle({ slot, code, claimId, phase: cancelled.phase || 'waiting', now: clock() }));
  return true;
}

async function allocateRoom(request, { reservation, name, options, lobby, getRoom, clock }) {
  const { slot, code, expiresAt, claim } = reservation;
  const room = getRoom(slot);
  const token = newToken();
  try {
    const result = await room.initialize({ slot, code, expiresAt, claim, name, token, ...options, now: clock() });
    if (!result.body.ok) {
      await bestEffort(() => lobby.release({ slot, code }));
      return jsonResponse(result);
    }
    const published = await lobby.publish({ slot, code, claimId: claim.id, now: clock() });
    if (!published.ok) {
      await cancelAttempt({ room, lobby, slot, code, token, expiresAt: claim.expiresAt, claimId: claim.id, clock });
      return jsonResponse(searchRetry());
    }
    const confirmed = await room.confirmAllocation({ code, claimId: claim.id, now: clock() });
    if (!confirmed.body.ok) {
      await cancelAttempt({ room, lobby, slot, code, token, expiresAt: claim.expiresAt, claimId: claim.id, clock });
      return jsonResponse(confirmed);
    }
    return jsonResponse(confirmed, sessionCookie(request, code, token));
  } catch (error) {
    // The creator may already be confirmed and another seat may have joined.
    // Its exact credential fences late initialization and ends that allocation
    // even then; it cannot end a replacement room or a different claimant.
    await cancelAttempt({ room, lobby, slot, code, token, expiresAt: claim.expiresAt, claimId: claim.id, clock });
    throw error;
  }
}

async function joinSearch(request, { reservation, name, options, lobby, getRoom, clock }) {
  const { slot, code, claim } = reservation;
  const room = getRoom(slot);
  const replacementToken = newToken();
  let result;
  try {
    result = await room.claimSeat({ code, claim, ...options, now: clock() });
    if (result.body.ok) result = await room.join({ code, claim, admissionExpiresAt: claim.expiresAt, token: readToken(request, code), newToken: replacementToken, name, ...options, now: clock() });
  } catch (error) {
    await cancelAttempt({ room, lobby, slot, code, token: replacementToken, expiresAt: claim.expiresAt, claimId: claim.id, clock });
    throw error;
  }
  await bestEffort(() => room.cancelClaim({ code, claimId: claim.id }));
  if (result.body.ok && result.body.phase === 'playing') {
    // The authoritative join succeeded: preserve its cookie even if registry
    // bookkeeping is temporarily unavailable. Later searches repair the phase.
    await bestEffort(() => lobby.markPlaying({ slot, code, now: clock() }));
  } else {
    const phase = result.leasePhase ?? (result.body.error === 'room_full' ? 'playing' : ['room_ended', 'room_not_found'].includes(result.body.error) ? 'ended' : 'waiting');
    await bestEffort(() => lobby.settle({ slot, code, claimId: claim.id, phase, now: clock() }));
  }
  return jsonResponse(result, result.body.ok && !result.body.resumed ? sessionCookie(request, code, replacementToken) : undefined);
}

/** Returns null for a non-API path so the host can serve an explicit asset list. */
export async function handleApi(request, { lobby, getRoom, now: clock = () => Date.now() }) {
  const url = new URL(request.url);
  if (url.pathname === '/health') {
    if (request.method !== 'GET') return jsonResponse(failure(405, 'method_not_allowed', 'Use GET.'));
    return jsonResponse({ body: { ok: true, service: 'rts-256-prealpha', protocol: 1, maxRooms: 4, seatsPerRoom: 2 } });
  }
  if (!url.pathname.startsWith('/api/')) return null;
  if (!['/api/create', '/api/join', '/api/search', '/api/state', '/api/command', '/api/leave'].includes(url.pathname)) return jsonResponse(failure(404, 'not_found', 'Unknown API endpoint.'));
  const isState = url.pathname === '/api/state';
  if (request.method !== (isState ? 'GET' : 'POST')) return jsonResponse(failure(405, 'method_not_allowed', `Use ${isState ? 'GET' : 'POST'}.`));
  const origin = request.headers.get('origin');
  if ((origin && origin !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site') return jsonResponse(failure(403, 'origin_rejected', 'This API only accepts same-origin browser requests.'));
  const parsed = isState ? { body: { code: url.searchParams.get('code') } } : await readJson(request);
  if (parsed.failure) return jsonResponse(parsed.failure);
  const body = parsed.body;
  const now = clock();
  if (url.pathname === '/api/create' || url.pathname === '/api/search') {
    const name = cleanName(body.name);
    if (!name) return jsonResponse(failure(400, 'invalid_name', 'Choose a name of 1–24 characters without markup or control characters.'));
    const options = admissionOptions(body, { withVisibility: url.pathname === '/api/create' });
    if (options.failure) return jsonResponse(options.failure);
    await reapWaiting({ lobby, getRoom, clock });
    const clientKey = await sourceKey(request);
    const reserved = url.pathname === '/api/search'
      ? await lobby.search({ now: clock(), clientKey, sessionCodes: sessionCodes(request), ...options })
      : await lobby.reserve({ now: clock(), clientKey, ...options });
    if (!reserved.body.ok) return jsonResponse(reserved);
    const reservation = reserved.body;
    if (reservation.action === 'resume') {
      const result = await getRoom(reservation.slot).join({ code: reservation.code, token: readToken(request, reservation.code), name, ...options, resumeOnly: true, now: clock() });
      if (result.release) await lobby.release(result.release);
      if (result.body.ok && result.body.phase === 'playing') await bestEffort(() => lobby.markPlaying({ slot: reservation.slot, code: reservation.code, now: clock() }));
      return jsonResponse(result);
    }
    if (reservation.action === 'join') return joinSearch(request, { reservation, name, options, lobby, getRoom, clock });
    return allocateRoom(request, { reservation, name, options: { ...options, visibility: url.pathname === '/api/search' ? 'public' : options.visibility }, lobby, getRoom, clock });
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
    const options = admissionOptions(body);
    if (options.failure) return jsonResponse(options.failure);
    const replacementToken = newToken();
    const admissionExpiresAt = clock() + LIMITS.claimMs;
    try {
      result = await room.join({ code, token, newToken: replacementToken, admissionExpiresAt, name, ...options, now: clock() });
    } catch (error) {
      await cancelAttempt({ room, lobby, slot, code, token: replacementToken, expiresAt: admissionExpiresAt, clock });
      throw error;
    }
    if (result.body.ok && !result.body.resumed) cookie = sessionCookie(request, code, replacementToken);
    if (result.body.ok && result.body.phase === 'playing') await bestEffort(() => lobby.markPlaying({ slot, code, now: clock() }));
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
