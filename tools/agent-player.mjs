// SPDX-License-Identifier: Apache-2.0
// External agent client: public HTTP snapshots and commands only. No simulation import.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const AGENT_LIMITS = Object.freeze({
  defaultBaseUrl: 'http://localhost:8080',
  defaultMaxRequests: 2400,
  hardMaxRequests: 5000,
  defaultMaxDurationMs: 600_000,
  hardMaxDurationMs: 600_000,
  cleanupRequestReserve: 2,
  pollIntervalMs: 500,
  minPollIntervalMs: 250,
  decisionIntervalMs: 1000,
  decisionTimeoutMs: 2500,
  maxDecisionTimeoutMs: 4000,
  cleanupBarrierTimeoutMs: 5000,
  commandIntervalMs: 200,
  maxCommandsPerDecision: 4,
  maxQueuedCommands: 8,
  maxUnitsPerCommand: 24,
  maxCommandBytes: 2048,
  requestTimeoutMs: 5000,
  maxRetries: 3,
});
const PHASES = new Set(['waiting', 'playing', 'ended', 'aborted']);
const MOBILE = new Set(['worker', 'spear', 'archer']);
const ROOM_CODE = /^[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/;
const COOKIE_NAME = /^rts_[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/;
const TERMINAL = new Set(['ended', 'aborted']);
const clone = (value) => value == null ? value : structuredClone(value);
const byteLength = (value) => new TextEncoder().encode(value).byteLength;
const distance2 = (one, two) => (one.x - two.x) ** 2 + (one.y - two.y) ** 2;

export class AgentClientError extends Error {
  constructor(code, { status = null, retryAfterMs = 0, ambiguous = false } = {}) {
    super(code);
    this.name = 'AgentClientError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.ambiguous = ambiguous;
  }
}

function boundedInteger(value, fallback, minimum, maximum, label) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw new AgentClientError(`invalid_${label}`);
  return result;
}

export function normalizeBaseUrl(value = AGENT_LIMITS.defaultBaseUrl) {
  let url;
  try { url = new URL(value); } catch { throw new AgentClientError('invalid_base_url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new AgentClientError('invalid_base_url');
  return url.origin;
}

export function agentDisplayName(value = 'Reference') {
  const supplied = String(value).trim().replace(/\s+/g, ' ');
  if (!supplied || /[\u0000-\u001f\u007f<>]/u.test(supplied)) throw new AgentClientError('invalid_agent_name');
  return (/^AGENT(?:\s|$)/.test(supplied) ? supplied : `AGENT ${supplied}`).slice(0, 24);
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function delay(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(new AgentClientError('stopped')); return; }
    const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(new AgentClientError('stopped')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolvePromise(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Validate against only the current public, player-filtered snapshot. */
export function validateAgentCommand(snapshot, command) {
  if (!snapshot?.self || !Array.isArray(snapshot.entities) || !command || typeof command !== 'object' || Array.isArray(command)) throw new AgentClientError('invalid_policy_command');
  const playerId = snapshot.self.playerId;
  const owned = (id, kinds) => snapshot.entities.find((entity) => entity.id === id && entity.ownerId === playerId && kinds.includes(entity.kind));
  const position = () => {
    if (![command.x, command.y].every(Number.isFinite) || command.x < 0 || command.x > snapshot.width || command.y < 0 || command.y > snapshot.height) throw new AgentClientError('invalid_policy_position');
    return { x: Math.round(command.x), y: Math.round(command.y) };
  };
  let result;
  if (['move', 'gather', 'attack', 'stop'].includes(command.kind)) {
    if (!Array.isArray(command.unitIds) || !command.unitIds.length || command.unitIds.length > AGENT_LIMITS.maxUnitsPerCommand) throw new AgentClientError('invalid_policy_selection');
    const unitIds = [...new Set(command.unitIds)];
    if (unitIds.some((id) => typeof id !== 'string' || !owned(id, [...MOBILE]))) throw new AgentClientError('policy_not_your_unit');
    result = { kind: command.kind, unitIds };
    if (command.kind === 'move') Object.assign(result, position());
    if (command.kind === 'gather') {
      if (unitIds.some((id) => !owned(id, ['worker'])) || !snapshot.deposits?.some((deposit) => deposit.id === command.depositId)) throw new AgentClientError('invalid_policy_gather');
      result.depositId = command.depositId;
    }
    if (command.kind === 'attack') {
      const target = snapshot.entities.find((entity) => entity.id === command.targetId && entity.team !== snapshot.self.team && entity.ownerId !== playerId);
      if (!target) throw new AgentClientError('policy_target_not_visible');
      result.targetId = target.id;
    }
  } else if (command.kind === 'build') {
    if (!owned(command.workerId, ['worker']) || !['barracks', 'tower'].includes(command.buildingKind)) throw new AgentClientError('invalid_policy_build');
    result = { kind: 'build', workerId: command.workerId, buildingKind: command.buildingKind, ...position() };
  } else if (command.kind === 'train') {
    const kind = command.unitKind;
    if (!['worker', 'spear', 'archer'].includes(kind) || !owned(command.buildingId, kind === 'worker' ? ['hall'] : ['barracks'])) throw new AgentClientError('invalid_policy_train');
    result = { kind: 'train', buildingId: command.buildingId, unitKind: kind };
  } else throw new AgentClientError('unknown_policy_command');
  if (byteLength(JSON.stringify(result)) > AGENT_LIMITS.maxCommandBytes) throw new AgentClientError('policy_command_too_large');
  return freeze(result);
}

export class AgentHttpClient {
  #baseUrl; #name; #fetch; #now; #sleep; #signal; #cookies = new Map();
  #startedAt; #maxRequests; #maxDurationMs; #requestTimeoutMs; #maxRetries;
  #requests = 0; #room = null; #code = null; #seq = 0; #queue = Promise.resolve();
  #pending = null; #lastCommandAt = -Infinity; #accepted = 0; #rejected = 0; #retries = 0;
  #applied = new Map(); #cleanup = { attempted: false, confirmed: false };
  #allocationUncertain = false;
  #queuedCommands = 0; #acceptedKinds = new Map();

  constructor({ baseUrl = AGENT_LIMITS.defaultBaseUrl, name = 'Reference', fetchImpl = fetch,
    now = () => Date.now(), sleep = delay, signal,
    maxRequests, maxDurationMs, requestTimeoutMs, maxRetries } = {}) {
    this.#baseUrl = normalizeBaseUrl(baseUrl);
    this.#name = agentDisplayName(name);
    if (typeof fetchImpl !== 'function' || typeof now !== 'function' || typeof sleep !== 'function') throw new AgentClientError('invalid_client_adapter');
    this.#fetch = fetchImpl; this.#now = now; this.#sleep = sleep; this.#signal = signal;
    this.#maxRequests = boundedInteger(maxRequests, AGENT_LIMITS.defaultMaxRequests, 4, AGENT_LIMITS.hardMaxRequests, 'request_budget');
    this.#maxDurationMs = boundedInteger(maxDurationMs, AGENT_LIMITS.defaultMaxDurationMs, 1000, AGENT_LIMITS.hardMaxDurationMs, 'duration_budget');
    this.#requestTimeoutMs = boundedInteger(requestTimeoutMs, AGENT_LIMITS.requestTimeoutMs, 100, 5000, 'request_timeout');
    this.#maxRetries = boundedInteger(maxRetries, AGENT_LIMITS.maxRetries, 0, 4, 'retry_limit');
    this.#startedAt = this.#now();
  }

  get name() { return this.#name; }
  get participantKind() { return 'agent'; }
  get code() { return this.#code; } // Shareable invitation code, never a session token.
  get phase() { return this.#room?.phase || null; }
  get playerId() { return this.#room?.playerId || null; }
  get room() { return clone(this.#room); }
  get remainingMs() { return Math.max(0, this.#maxDurationMs - (this.#now() - this.#startedAt)); }
  get remainingRequests() { return Math.max(0, this.#maxRequests - AGENT_LIMITS.cleanupRequestReserve - this.#requests); }

  observe() { return freeze(clone(this.#room?.snapshot || null)); }

  stats() {
    return {
      requests: this.#requests, maxRequests: this.#maxRequests,
      elapsedMs: Math.max(0, this.#now() - this.#startedAt), maxDurationMs: this.#maxDurationMs,
      acceptedCommands: this.#accepted, rejectedCommands: this.#rejected, retriedRequests: this.#retries,
      acceptedCommandKinds: Object.fromEntries(this.#acceptedKinds),
      appliedCommandsObserved: [...this.#applied.values()].filter((ok) => ok).length,
      failedCommandsObserved: [...this.#applied.values()].filter((ok) => !ok).length,
      pendingCommandUncertain: Boolean(this.#pending), cleanup: { ...this.#cleanup },
      allocationOutcomeUnknown: this.#allocationUncertain,
    };
  }

  #budget(cleanup = false) {
    if (!cleanup && this.#signal?.aborted) throw new AgentClientError('stopped');
    if (!cleanup && this.remainingMs <= 0) throw new AgentClientError('duration_limit');
    if (this.#requests >= this.#maxRequests - (cleanup ? 0 : AGENT_LIMITS.cleanupRequestReserve)) throw new AgentClientError('request_budget_exhausted');
  }

  async wait(ms) {
    this.#budget();
    if (!Number.isFinite(ms) || ms < 0 || ms > this.remainingMs) throw new AgentClientError('duration_limit');
    // Short slices keep cancellation responsive even for a 60-second admission wait.
    let left = ms;
    while (left > 0) {
      const slice = Math.min(1000, left);
      await this.#sleep(slice, this.#signal);
      left -= slice;
      this.#budget();
    }
  }

  #captureCookies(headers) {
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie')].filter(Boolean);
    for (const cookie of cookies) {
      const [name, value] = cookie.split(';')[0].split('=');
      if (!COOKIE_NAME.test(name)) continue;
      if (!value || /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(cookie)) this.#cookies.delete(name);
      else if (/^[a-f0-9]{64}$/i.test(value)) {
        this.#cookies.set(name, value);
        if (!this.#code) this.#code = name.slice(4);
      }
    }
    if (this.#cookies.size > 4) throw new AgentClientError('unexpected_cookie_count');
  }

  async #once(path, bodyText, { cleanup = false } = {}) {
    this.#budget(cleanup);
    this.#requests++;
    const timeout = AbortSignal.timeout(cleanup ? 2000 : Math.min(this.#requestTimeoutMs, Math.max(1, this.remainingMs)));
    const signal = !cleanup && this.#signal ? AbortSignal.any([timeout, this.#signal]) : timeout;
    let response;
    try {
      response = await this.#fetch(this.#baseUrl + path, {
        method: bodyText === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store', signal,
        headers: { Origin: this.#baseUrl, Cookie: [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...(bodyText === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(bodyText === undefined ? {} : { body: bodyText }),
      });
      this.#captureCookies(response.headers);
    } catch (error) {
      if (error instanceof AgentClientError) throw error;
      throw new AgentClientError(!cleanup && this.#signal?.aborted ? 'stopped' : 'transport_error', { ambiguous: true });
    }
    let data;
    try { data = await response.json(); }
    catch { throw new AgentClientError('invalid_server_response', { status: response.status, ambiguous: response.ok || response.status >= 500 }); }
    if (!response.ok || !data?.ok) {
      const code = typeof data?.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(data.error) ? data.error : 'server_error';
      const seconds = Number(response.headers.get('retry-after'));
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
      throw new AgentClientError(code, { status: response.status, retryAfterMs, ambiguous: response.status >= 500 });
    }
    return data;
  }

  async #request(path, body, { retryAmbiguous = true, cleanup = false, retries = this.#maxRetries } = {}) {
    const text = body === undefined ? undefined : JSON.stringify(body);
    let deliveryUncertain = false;
    const preserveUncertainty = (error) => {
      if (!deliveryUncertain) return error;
      return new AgentClientError(error instanceof AgentClientError ? error.code : 'retry_interrupted', {
        status: error.status ?? null, retryAfterMs: error.retryAfterMs || 0, ambiguous: true,
      });
    };
    for (let attempt = 0; ; attempt++) {
      try { return await this.#once(path, text, { cleanup }); }
      catch (error) {
        deliveryUncertain ||= error.ambiguous === true;
        const retryable = error instanceof AgentClientError && (error.status === 429 || (error.status === 409 && error.code === 'search_retry') || (retryAmbiguous && error.ambiguous));
        if (!retryable || attempt >= retries || cleanup) throw preserveUncertainty(error);
        try { await this.wait(error.retryAfterMs || Math.min(2000, 250 * 2 ** attempt)); }
        catch (interruption) { throw preserveUncertainty(interruption); }
        this.#retries++;
      }
    }
  }

  #accept(data) {
    if (!ROOM_CODE.test(data.code || '') || typeof data.playerId !== 'string' || !data.playerId || !PHASES.has(data.phase) || !Number.isSafeInteger(data.epoch)) throw new AgentClientError('invalid_room_response');
    if (this.#code && data.code !== this.#code) throw new AgentClientError('unexpected_room_change');
    this.#code = data.code;
    if (data.participantKind !== 'agent' || data.allowAgents !== true) throw new AgentClientError('agent_declaration_not_confirmed');
    if (this.#room && data.playerId !== this.#room.playerId) throw new AgentClientError('unexpected_seat_change');
    if (this.#room && data.epoch !== this.#room.epoch) throw new AgentClientError('unexpected_authority_epoch');
    const snapshot = data.snapshot;
    if (snapshot && (snapshot.self?.playerId !== data.playerId || !Array.isArray(snapshot.entities) || !Array.isArray(snapshot.players) || !Number.isSafeInteger(snapshot.tick))) throw new AgentClientError('invalid_filtered_snapshot');
    if (snapshot) {
      const self = snapshot.players.find((player) => player.id === data.playerId);
      if (self?.participantKind !== 'agent' || self.bot !== false) throw new AgentClientError('agent_label_not_confirmed');
      this.#seq = Math.max(this.#seq, snapshot.self.lastQueuedSeq || 0, snapshot.self.lastAppliedSeq || 0);
      for (const result of snapshot.commandResults || []) if (Number.isSafeInteger(result.seq)) this.#applied.set(result.seq, result.ok === true);
    }
    const older = this.#room?.snapshot && snapshot && snapshot.tick < this.#room.snapshot.tick;
    const terminalRegression = TERMINAL.has(this.#room?.phase) && !TERMINAL.has(data.phase);
    const waitingRegression = this.#room?.phase === 'playing' && data.phase === 'waiting';
    if (!older && !terminalRegression && !waitingRegression) this.#room = clone(data);
    return this.room;
  }

  async connect({ mode = 'search', code, visibility = 'private' } = {}) {
    if (this.#room) throw new AgentClientError('already_connected');
    if (!['search', 'create', 'join'].includes(mode) || !['private', 'public'].includes(visibility)) throw new AgentClientError('invalid_connect_mode');
    const body = { name: this.#name, participantKind: 'agent', allowAgents: true };
    if (mode === 'join') {
      const normalized = String(code || '').toUpperCase().replace(/[\s-]/g, '');
      if (!ROOM_CODE.test(normalized)) throw new AgentClientError('invalid_room_code');
      body.code = normalized;
    }
    if (mode === 'create') body.visibility = visibility;
    try { return this.#accept(await this.#request(`/api/${mode}`, body, { retryAmbiguous: false })); }
    catch (error) {
      // If response headers reached us, the room cookie identifies the existing
      // allocation. If no cookie arrived, never blindly create another room.
      if (error.ambiguous && this.#code && this.#cookies.has(`rts_${this.#code}`)) return this.reconnect();
      if (error.ambiguous) this.#allocationUncertain = true;
      throw error;
    }
  }

  async reconnect() {
    if (!this.#code || !this.#cookies.has(`rts_${this.#code}`)) throw new AgentClientError('no_resumable_agent_session');
    return this.#accept(await this.#request('/api/join', { code: this.#code, name: this.#name, participantKind: 'agent', allowAgents: true }));
  }

  async readState() {
    if (!this.#code || !this.#room) throw new AgentClientError('not_connected');
    return this.#accept(await this.#request(`/api/state?code=${this.#code}`));
  }

  command(command) {
    if (this.#queuedCommands >= AGENT_LIMITS.maxQueuedCommands) return Promise.reject(new AgentClientError('agent_command_queue_full'));
    let requested;
    try { requested = clone(command); } catch { return Promise.reject(new AgentClientError('invalid_policy_command')); }
    this.#queuedCommands++;
    const queued = this.#queue.then(async () => {
      if (this.#pending) throw new AgentClientError('command_outcome_unknown', { ambiguous: true });
      if (this.#room?.phase !== 'playing') throw new AgentClientError('room_not_playing');
      const normalized = validateAgentCommand(this.#room.snapshot, requested);
      const wait = Math.max(0, this.#lastCommandAt + AGENT_LIMITS.commandIntervalMs - this.#now());
      if (wait) await this.wait(wait);
      this.#budget();
      const envelope = freeze({ code: this.#code, protocol: 1, epoch: this.#room.epoch, seq: ++this.#seq, command: normalized });
      this.#pending = envelope;
      this.#lastCommandAt = this.#now();
      try {
        const data = await this.#request('/api/command', envelope);
        if (data.accepted !== true || data.seq !== envelope.seq) throw new AgentClientError('invalid_command_ack', { ambiguous: true });
        let room;
        try { room = this.#accept(data); }
        catch (error) {
          // The command may have committed, but an inconsistent authority or
          // snapshot cannot be a conclusive acknowledgement for this session.
          throw new AgentClientError(error instanceof AgentClientError ? error.code : 'invalid_command_response', { ambiguous: true });
        }
        this.#pending = null;
        this.#accepted++;
        this.#acceptedKinds.set(normalized.kind, (this.#acceptedKinds.get(normalized.kind) || 0) + 1);
        return room;
      } catch (error) {
        if (!error.ambiguous) { this.#pending = null; this.#rejected++; }
        throw error;
      }
    }).finally(() => { this.#queuedCommands--; });
    this.#queue = queued.catch(() => {});
    return queued;
  }

  async leave() {
    if (!this.#code || !this.#cookies.has(`rts_${this.#code}`)) return { ...this.#cleanup };
    this.#cleanup.attempted = true;
    for (let attempt = 0; attempt < AGENT_LIMITS.cleanupRequestReserve; attempt++) {
      try {
        const result = await this.#request('/api/leave', { code: this.#code }, { cleanup: true, retries: 0 });
        this.#cleanup.confirmed = result.ok === true && TERMINAL.has(result.phase);
        break;
      } catch (error) {
        if (error.status === 404) { this.#cleanup.confirmed = true; break; }
        if (!error.ambiguous || this.#requests >= this.#maxRequests) break;
      }
    }
    this.#cookies.clear();
    return { ...this.#cleanup };
  }
}

/** A provider-neutral reference policy using only its immutable snapshot input. */
export function createReferencePolicy() {
  const lastIssued = new Map();
  const assignedSites = new Map();
  let buildAttempt = 0;
  const policy = (snapshot, { playerId = snapshot?.self?.playerId } = {}) => {
    if (!snapshot || snapshot.phase !== 'playing' || playerId !== snapshot.self.playerId) return [];
    const owned = snapshot.entities.filter((entity) => entity.ownerId === playerId && entity.hp > 0);
    const workers = owned.filter((entity) => entity.kind === 'worker');
    const army = owned.filter((entity) => ['spear', 'archer'].includes(entity.kind));
    const hall = owned.find((entity) => entity.kind === 'hall' && entity.complete);
    const barracks = owned.filter((entity) => entity.kind === 'barracks');
    const commands = [], assigned = new Set();
    let food = snapshot.self.food, timber = snapshot.self.timber;
    const tick = snapshot.tick;
    const ready = (key, ticks = 30) => tick - (lastIssued.get(key) ?? -Infinity) >= ticks;
    const issue = (key, command) => {
      if (commands.length >= AGENT_LIMITS.maxCommandsPerDecision) return false;
      commands.push(command); lastIssued.set(key, tick); return true;
    };
    const queuedWorkers = owned.reduce((count, entity) => count + (entity.queue || []).filter((entry) => entry.kind === 'worker').length, 0);
    let plannedPopulation = snapshot.self.mobileCount + (snapshot.self.queuedMobileCount || 0);
    const cap = Math.min(24, snapshot.self.mobileCap || 24);

    if (hall && !barracks.length && timber >= 100 && workers.length && ready('build', 60)) {
      const forward = hall.x < snapshot.width / 2 ? 1 : -1;
      const offsets = [[140,100],[140,-100],[0,140],[180,0],[-100,100],[-100,-100]];
      const points = offsets.map(([x,y]) => ({ x: Math.round((hall.x + forward*x)/20)*20, y: Math.round((hall.y+y)/20)*20 }));
      for (let index = 0; index < points.length; index++) {
        const point = points[(buildAttempt + index) % points.length];
        if (point.x < 45 || point.x > snapshot.width - 45 || point.y < 45 || point.y > snapshot.height - 45) continue;
        if (snapshot.entities.some((entity) => ['hall','barracks','tower'].includes(entity.kind) && distance2(entity,point) < (entity.kind==='hall'?100:84)**2)) continue;
        if (snapshot.deposits.some((deposit) => distance2(deposit,point)<70**2) || snapshot.sites.some((site) => distance2(site,point)<64**2)) continue;
        const worker = workers.filter((unit) => unit.order?.kind !== 'build').sort((a,b) => distance2(a,point)-distance2(b,point))[0];
        if (!worker || distance2(worker,point)>240**2) continue;
        issue('build',{kind:'build',workerId:worker.id,buildingKind:'barracks',...point});
        assigned.add(worker.id); timber -= 100; buildAttempt++; break;
      }
    }
    for (let index = 0; index < workers.length && commands.length < 4; index++) {
      const worker = workers[index];
      if (assigned.has(worker.id) || worker.order?.kind === 'build' || !ready(worker.id)) continue;
      const currentDeposit = snapshot.deposits.find((deposit) => deposit.id === worker.order?.targetId);
      if (worker.order?.kind === 'gather' && currentDeposit?.remaining !== 0) continue;
      const kind = index % 3 === 0 ? 'timber' : 'food';
      const deposit = snapshot.deposits.filter((entry) => entry.kind === kind && typeof entry.remaining === 'number' && entry.remaining > 0).sort((a,b) => distance2(a,worker)-distance2(b,worker))[0];
      if (deposit) issue(worker.id,{kind:'gather',unitIds:[worker.id],depositId:deposit.id});
    }
    if (hall && workers.length + queuedWorkers < 6 && (hall.queue?.length || 0) < 2 && food >= 30 && plannedPopulation < cap && ready(`train:${hall.id}`,20)) {
      if (issue(`train:${hall.id}`,{kind:'train',buildingId:hall.id,unitKind:'worker'})) { food -= 30; plannedPopulation++; }
    }
    for (const building of barracks.filter((entity) => entity.complete)) {
      if (plannedPopulation >= cap || (building.queue?.length || 0)>=2 || !ready(`train:${building.id}`,20)) continue;
      const ranged = army.filter((entity) => entity.kind==='archer').length;
      const kind = ranged * 3 < army.length && timber >= 30 ? 'archer' : 'spear';
      const cost = kind === 'archer' ? {food:35,timber:30} : {food:40,timber:20};
      if (food >= cost.food && timber >= cost.timber && issue(`train:${building.id}`,{kind:'train',buildingId:building.id,unitKind:kind})) { food -= cost.food; timber -= cost.timber; plannedPopulation++; }
    }
    const enemies = snapshot.entities.filter((entity) => entity.team !== snapshot.self.team && entity.ownerId !== playerId && entity.hp > 0);
    const offset = [...playerId].reduce((sum,char)=>sum+char.charCodeAt(0),0) % Math.max(1,snapshot.sites.length);
    for (const unit of army) {
      if (commands.length>=4 || !ready(unit.id,40)) continue;
      const enemy = enemies.filter((entry)=>distance2(entry,unit)<=240**2).sort((a,b)=>distance2(a,unit)-distance2(b,unit))[0];
      if (enemy) {
        if (unit.order?.kind!=='attack' || unit.order.targetId!==enemy.id) issue(unit.id,{kind:'attack',unitIds:[unit.id],targetId:enemy.id});
        continue;
      }
      if (!snapshot.sites.length) continue;
      if (!assignedSites.has(unit.id)) assignedSites.set(unit.id,(assignedSites.size+offset)%snapshot.sites.length);
      const site = snapshot.sites[assignedSites.get(unit.id)];
      if (distance2(unit,site)<=38**2) continue;
      if (unit.order?.kind==='move' && distance2(unit.order,site)<=18**2) continue;
      issue(unit.id,{kind:'move',unitIds:[unit.id],x:site.x,y:site.y});
    }
    // Both maps are bounded by the finite match's entity/command limits.
    return commands;
  };
  Object.defineProperty(policy,'policyName',{value:'reference-snapshot-policy-v1'});
  return policy;
}

async function decideWithin(policy, snapshot, context, timeoutMs, parentSignal) {
  const abort = new AbortController();
  let timer, stop;
  if (parentSignal?.aborted) throw new AgentClientError('stopped');
  const signal = parentSignal ? AbortSignal.any([abort.signal, parentSignal]) : abort.signal;
  try {
    return await Promise.race([
      Promise.resolve().then(() => policy(snapshot, { ...context, signal })),
      new Promise((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new AgentClientError('policy_timeout')); }, timeoutMs); }),
      new Promise((_, reject) => { stop = () => reject(new AgentClientError('stopped')); parentSignal?.addEventListener('abort', stop, { once:true }); }),
    ]);
  } finally { clearTimeout(timer); parentSignal?.removeEventListener('abort',stop); abort.abort(); }
}

/** Run one external agent through the same room API as a human client. */
export async function runAgent({ mode = 'search', code, visibility = 'private', policy = createReferencePolicy(),
  pollIntervalMs = AGENT_LIMITS.pollIntervalMs, decisionIntervalMs = AGENT_LIMITS.decisionIntervalMs,
  decisionTimeoutMs = AGENT_LIMITS.decisionTimeoutMs, onEvent = () => {}, beforeCleanup,
  ...clientOptions } = {}) {
  if (typeof policy !== 'function' || typeof onEvent !== 'function') throw new AgentClientError('invalid_policy');
  if (beforeCleanup !== undefined && typeof beforeCleanup !== 'function') throw new AgentClientError('invalid_cleanup_barrier');
  boundedInteger(pollIntervalMs,500,AGENT_LIMITS.minPollIntervalMs,2000,'poll_interval');
  boundedInteger(decisionIntervalMs,1000,500,5000,'decision_interval');
  boundedInteger(decisionTimeoutMs,AGENT_LIMITS.decisionTimeoutMs,100,AGENT_LIMITS.maxDecisionTimeoutMs,'decision_timeout');
  const client = new AgentHttpClient(clientOptions);
  const clock = clientOptions.now || (() => Date.now());
  const report = {
    schemaVersion: 1, type: 'external-agent-match', participantKind: 'agent',
    agentName: client.name, policy: policy.policyName || 'custom-provider-neutral-policy',
    outcome: 'pending', externalAgentSessionsControlled: 1, builtInBotSessionsControlled: 0,
    independentHumanParticipants: 0, observedDeclaredParticipants: null,
    result: null, terminalReason: null, finalTick: null, stalePolicyOrdersSkipped: 0,
  };
  let lastDecisionAt = -Infinity, lastProgressTick = -Infinity;
  try {
    await client.connect({ mode, code, visibility });
    onEvent({ type:'connected', code:client.code, playerId:client.playerId, participantKind:'agent', name:client.name, phase:client.phase });
    while (true) {
      const room = client.room;
      const snapshot = client.observe();
      if (room?.phase === 'playing' || snapshot?.phase === 'finished') {
        report.observedDeclaredParticipants = {
          agents: snapshot.players.filter((player)=>player.participantKind==='agent'&&!player.bot).length,
          humanDeclarations: snapshot.players.filter((player)=>player.participantKind==='human'&&!player.bot).length,
          builtInBots: snapshot.players.filter((player)=>player.bot).length,
          independentHumansVerified: 0,
        };
      }
      if (snapshot) report.finalTick = snapshot.tick;
      if (TERMINAL.has(room?.phase)) {
        report.terminalReason = room.terminalReason || room.phase;
        if (snapshot?.phase === 'finished' && snapshot.result) { report.outcome='completed'; report.result=clone(snapshot.result); }
        else report.outcome = room.phase === 'aborted' ? 'room_aborted' : 'room_ended';
        break;
      }
      if (room?.phase === 'playing' && snapshot && clock()-lastDecisionAt >= decisionIntervalMs) {
        if (client.remainingRequests <= 0) throw new AgentClientError('request_budget_exhausted');
        if (client.remainingMs <= 0) throw new AgentClientError('duration_limit');
        lastDecisionAt = clock();
        const commands = await decideWithin(policy, snapshot, freeze({playerId:client.playerId,epoch:room.epoch,limits:AGENT_LIMITS,remainingRequests:client.remainingRequests,remainingMs:client.remainingMs}), decisionTimeoutMs, clientOptions.signal);
        if (!Array.isArray(commands) || commands.length>AGENT_LIMITS.maxCommandsPerDecision) throw new AgentClientError('policy_decision_limit');
        for (const command of commands) {
          if (client.phase!=='playing') break;
          try { await client.command(command); }
          catch (error) {
            // A target can die or leave vision while earlier commands in this
            // decision are in flight. Discard that stale order, then observe again.
            if (error instanceof AgentClientError && ['policy_not_your_unit','policy_target_not_visible','invalid_policy_build','invalid_policy_train'].includes(error.code)) { report.stalePolicyOrdersSkipped++; continue; }
            if (error instanceof AgentClientError && error.status===400 && !error.ambiguous && !['protocol_mismatch','stale_or_conflicting_sequence'].includes(error.code)) continue;
            if (error instanceof AgentClientError && error.status===409 && error.code==='room_ended') break;
            throw error;
          }
        }
      }
      if (snapshot && snapshot.tick-lastProgressTick>=200) {
        lastProgressTick=snapshot.tick;
        onEvent({type:'progress',phase:client.phase,tick:snapshot.tick,requests:client.stats().requests,participantKind:'agent',mobileCount:snapshot.self.mobileCount,buildingCount:snapshot.self.buildingCount,scores:snapshot.players.map(player=>({team:player.team,score:player.score||0}))});
      }
      await client.wait(pollIntervalMs);
      await client.readState();
    }
  } catch (error) {
    report.outcome = error instanceof AgentClientError && ['stopped','duration_limit','request_budget_exhausted'].includes(error.code) ? error.code : 'error';
    report.error = error instanceof AgentClientError ? error.code : 'policy_or_client_error';
  } finally {
    let cleanupTimer;
    try {
      if (beforeCleanup) await Promise.race([
        Promise.resolve().then(()=>beforeCleanup(freeze(clone(report)))),
        new Promise((_,reject)=>{cleanupTimer=setTimeout(()=>reject(new AgentClientError('cleanup_barrier_timeout')),AGENT_LIMITS.cleanupBarrierTimeoutMs);}),
      ]);
    } catch(error) {
      report.cleanupBarrierError = error instanceof AgentClientError ? error.code : 'cleanup_barrier_failed';
    } finally {
      clearTimeout(cleanupTimer);
      await client.leave();
      Object.assign(report,client.stats());
    }
  }
  return report;
}

function deploymentProvenance(receipt, origin, expectedDeploymentId) {
  if (receipt === undefined) {
    if (expectedDeploymentId !== undefined) throw new AgentClientError('backend_receipt_required');
    return { source: 'not_supplied', apiAttested: false };
  }
  if (!receipt || typeof receipt !== 'object' || !/^[a-f0-9-]{32,36}$/i.test(receipt.deploymentId || '')) throw new AgentClientError('invalid_backend_receipt');
  if (expectedDeploymentId !== undefined && receipt.deploymentId !== expectedDeploymentId) throw new AgentClientError('deployment_receipt_mismatch');
  if (normalizeBaseUrl(receipt.url) !== origin) throw new AgentClientError('deployment_origin_mismatch');
  const backendModuleSha256 = {};
  for (const path of ['deploy/worker.mjs', 'deploy/room.mjs', 'shared/sim.mjs']) {
    const hash = receipt.modules?.[path]?.sha256;
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) throw new AgentClientError('invalid_backend_receipt');
    backendModuleSha256[path] = hash.toLowerCase();
  }
  // Deliberately whitelist fields: an operator receipt may contain unrelated
  // account or upload details. The HTTP match API does not attest these hashes.
  return { source: 'operator_supplied_deployment_receipt', apiAttested: false,
    deploymentId: receipt.deploymentId, origin, backendModuleSha256 };
}

/** One controlled, private two-agent match. Both terminal observations precede leave. */
export async function runAgentPair({ baseUrl = AGENT_LIMITS.defaultBaseUrl, name = 'Pair QA',
  backendReceipt, deploymentId, cleanupBarrierTimeoutMs = 4000, onEvent = () => {},
  policyFactory = createReferencePolicy, signal, ...clientOptions } = {}) {
  const origin = normalizeBaseUrl(baseUrl);
  if (typeof onEvent !== 'function' || typeof policyFactory !== 'function') throw new AgentClientError('invalid_pair_callback');
  boundedInteger(cleanupBarrierTimeoutMs, 4000, 100, 4500, 'pair_cleanup_barrier');
  const provenance = deploymentProvenance(backendReceipt, origin, deploymentId);
  const startedAtUtc = new Date().toISOString();
  const started = Date.now();
  const sourceSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex');
  // Make distinct policy instances: the reference policy retains bounded order
  // cooldowns, and the two players must not share those private local decisions.
  const policies = [policyFactory(), policyFactory()];
  if (policies.some(policy => typeof policy !== 'function')) throw new AgentClientError('invalid_policy');
  const stop = new AbortController();
  const pairSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const terminalObservations = [null, null], connected = [false, false];
  let releaseBarrier, barrierTimer, barrierReleased = false, barrierTimedOut = false;
  let bothObservedBeforeLeave = false, resolveCode;
  const barrier = new Promise(resolvePromise => { releaseBarrier = resolvePromise; });
  const codeReady = new Promise(resolvePromise => { resolveCode = resolvePromise; });
  const release = () => { if (!barrierReleased) { barrierReleased = true; clearTimeout(barrierTimer); releaseBarrier(); } };
  const beforeCleanup = index => async observation => {
    terminalObservations[index] = observation;
    if (observation.outcome !== 'completed') { stop.abort(); release(); return; }
    if (terminalObservations.every(Boolean)) {
      bothObservedBeforeLeave = terminalObservations.every(item => item.outcome === 'completed');
      release();
      return;
    }
    if (!barrierReleased && !barrierTimer) barrierTimer = setTimeout(() => {
      barrierTimedOut = true;
      stop.abort();
      release();
    }, cleanupBarrierTimeoutMs);
    await barrier;
  };
  const events = index => event => {
    if (event.type === 'connected') {
      connected[index] = true;
      if (index === 0) resolveCode(event.code);
    }
    const { code: invitationCode, ...safeEvent } = event;
    void invitationCode;
    onEvent({ agentIndex: index + 1, ...safeEvent });
  };
  const reports = [];
  try {
    const first = runAgent({ ...clientOptions, baseUrl: origin, name: `${name} one`,
      signal: pairSignal, policy: policies[0], mode: 'create', visibility: 'private',
      onEvent: events(0), beforeCleanup: beforeCleanup(0) });
    const allocation = await Promise.race([
      codeReady.then(code => ({ code })),
      first.then(report => ({ report })),
    ]);
    if (allocation.report) reports.push(allocation.report);
    else {
      const second = runAgent({ ...clientOptions, baseUrl: origin, name: `${name} two`,
        signal: pairSignal, policy: policies[1], mode: 'join', code: allocation.code,
        visibility: 'private', onEvent: events(1), beforeCleanup: beforeCleanup(1) });
      reports.push(...await Promise.all([first, second]));
    }
  } finally { clearTimeout(barrierTimer); release(); }
  const sameResult = reports.length === 2 && reports.every(report => report.outcome === 'completed' && report.result) &&
    reports[0].finalTick === reports[1].finalTick &&
    ['winnerTeam', 'reason', 'tick'].every(key => reports[0].result[key] === reports[1].result[key]);
  const onlyDeclaredAgents = reports.length === 2 && reports.every(report => report.observedDeclaredParticipants?.agents === 2 &&
    report.observedDeclaredParticipants.humanDeclarations === 0 && report.observedDeclaredParticipants.builtInBots === 0);
  const cleanupConfirmed = reports.length > 0 && reports.every(report => report.cleanup.confirmed && !report.allocationOutcomeUnknown && !report.cleanupBarrierError);
  const kinds = {};
  for (const report of reports) for (const [kind, count] of Object.entries(report.acceptedCommandKinds || {})) kinds[kind] = (kinds[kind] || 0) + count;
  const passed = sameResult && onlyDeclaredAgents && bothObservedBeforeLeave && !barrierTimedOut && cleanupConfirmed;
  return {
    schemaVersion: 1, type: 'private-two-external-agent-match', outcome: passed ? 'passed' : 'failed',
    startedAtUtc, completedAtUtc: new Date().toISOString(), elapsedSeconds: (Date.now() - started) / 1000,
    targetOrigin: origin, visibility: 'private', allowAgents: true,
    externalAgentSessionsConnected: connected.filter(Boolean).length,
    builtInBots: 0, automatedHumanDeclaredSeats: 0, independentHumanParticipants: 0,
    observedOnlyTwoDeclaredAgents: onlyDeclaredAgents,
    bothObservedFinalResultBeforeLeave: bothObservedBeforeLeave,
    cleanupBarrier: { timeoutMs: cleanupBarrierTimeoutMs, timedOut: barrierTimedOut },
    sameFinalResult: Boolean(sameResult), result: sameResult ? clone(reports[0].result) : null,
    finalTick: sameResult ? reports[0].finalTick : null,
    requests: reports.reduce((sum, report) => sum + report.requests, 0),
    maxRequestsPerAgent: clientOptions.maxRequests ?? AGENT_LIMITS.defaultMaxRequests,
    maxRequestsCombined: (clientOptions.maxRequests ?? AGENT_LIMITS.defaultMaxRequests) * 2,
    maxDurationMsPerAgent: clientOptions.maxDurationMs ?? AGENT_LIMITS.defaultMaxDurationMs,
    acceptedCommandKinds: kinds, cleanup: { confirmed: cleanupConfirmed },
    clientSource: { path: 'tools/agent-player.mjs', sha256: sourceSha256, provenance: 'local_file_bytes_read_at_runner_start' },
    backendProvenance: provenance, agents: reports,
    limitations: [
      'Two declared external agents; no independently verified human participants.',
      'Policies consume only public, player-filtered HTTP snapshots.',
      'Deployment hashes come from the optional operator receipt, not HTTP API attestation.',
      'One bounded match does not establish production performance, concurrency capacity, or human usability.',
    ],
  };
}

function parseArgs(argv) {
  const options = { baseUrl: process.env.RTS_BASE_URL || AGENT_LIMITS.defaultBaseUrl };
  for (let index=0;index<argv.length;index++) {
    const flag=argv[index];
    if (flag==='--help'||flag==='-h') return {help:true};
    if (flag==='--pair') options.pair=true;
    else if (flag==='--search') options.mode='search';
    else if (flag==='--create') options.mode='create';
    else if (flag==='--join') { options.mode='join'; options.code=argv[++index]; }
    else if (flag==='--public') options.visibility='public';
    else if (flag==='--base-url') options.baseUrl=argv[++index];
    else if (flag==='--name') options.name=argv[++index];
    else if (flag==='--max-seconds') options.maxDurationMs=Number(argv[++index])*1000;
    else if (flag==='--max-requests') options.maxRequests=Number(argv[++index]);
    else if (flag==='--backend-receipt') options.backendReceiptPath=argv[++index];
    else if (flag==='--deployment-id') options.deploymentId=argv[++index];
    else throw new AgentClientError('unknown_cli_option');
  }
  return options;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const stop=new AbortController();
  process.once('SIGINT',()=>stop.abort()); process.once('SIGTERM',()=>stop.abort());
  try {
    const options=parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write('External AGENT player, Node 22+. Defaults to http://localhost:8080 and public agent-compatible search.\n\nnode tools/agent-player.mjs [--search | --create | --join CODE | --pair] [--public] [--name LABEL]\n  [--base-url ORIGIN] [--max-seconds 600] [--max-requests 2400]\n  [--backend-receipt FILE --deployment-id ID] (pair only)\n\n--pair always creates one private room and joins its known code. Request budget is per agent.\nOnly use a server where agent play is permitted. Match cookies are never printed.\n');
    } else {
      if (options.pair && (options.mode || options.visibility)) throw new AgentClientError('pair_requires_private_mode');
      if (!options.pair && (options.backendReceiptPath || options.deploymentId)) throw new AgentClientError('receipt_requires_pair_mode');
      if (options.backendReceiptPath) {
        try { options.backendReceipt = JSON.parse(await readFile(options.backendReceiptPath, 'utf8')); }
        catch { throw new AgentClientError('invalid_backend_receipt'); }
      }
      const report=await (options.pair ? runAgentPair : runAgent)({...options,signal:stop.signal,onEvent:(event)=>process.stderr.write(JSON.stringify(event)+'\n')});
      process.stdout.write(JSON.stringify(report,null,2)+'\n');
      process.exitCode=['completed','passed'].includes(report.outcome)?0:report.outcome==='stopped'?130:1;
    }
  } catch(error) {
    process.stderr.write(JSON.stringify({error:error instanceof AgentClientError?error.code:'agent_client_failed'})+'\n');
    process.exitCode=1;
  }
}
