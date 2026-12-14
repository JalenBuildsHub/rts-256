/**
 * RTS-256 first playable simulation. Two seats, not a 256-player benchmark.
 * Pure JSON state + fixed ticks. No wall clock, I/O, DOM, or unseeded randomness.
 */

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const COMMAND_COSTS = freeze({
  build: { barracks: { food: 0, timber: 100 }, tower: { food: 0, timber: 75 } },
  train: {
    worker: { food: 30, timber: 0 },
    spear: { food: 40, timber: 20 },
    archer: { food: 35, timber: 30 },
  },
});

export const RULES = freeze({
  tickRate: 20, width: 1280, height: 800, maxTicks: 9600,
  scoreToWin: 60, captureTicks: 400, scoreIntervalTicks: 100,
  mobileCap: 24, buildingCap: 12, captureRadius: 64,
  buildTicks: { barracks: 120, tower: 100 },
  trainTicks: { worker: 60, spear: 100, archer: 100 },
  costs: COMMAND_COSTS,
  startingResources: { food: 120, timber: 160 },
  cargoCapacity: 20, gatherTicks: 8, gatherAmount: 2,
});

const STATS = freeze({
  hall: { hp: 650, radius: 48, vision: 250, damage: 7, range: 100, cooldown: 40 },
  barracks: { hp: 350, radius: 34, vision: 185 },
  tower: { hp: 280, radius: 22, vision: 290, damage: 9, range: 145, cooldown: 28 },
  worker: { hp: 50, radius: 8, vision: 175, speed: 2, damage: 2, range: 20, cooldown: 30 },
  spear: { hp: 95, radius: 11, vision: 210, speed: 3, damage: 11, range: 27, cooldown: 20 },
  archer: { hp: 60, radius: 10, vision: 210, speed: 3, damage: 7, range: 135, cooldown: 26 },
});

const MOBILE = new Set(['worker', 'spear', 'archer']);
const BUILDING = new Set(['hall', 'barracks', 'tower']);
const CELL = 20;
const COLS = RULES.width / CELL;
const ROWS = RULES.height / CELL;
const navigationCache = new WeakMap(); // Derived only; never required for replay.
const sq = (n) => n * n;
const distance2 = (a, b) => sq(a.x - b.x) + sq(a.y - b.y);
const compareId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const playerFor = (state, id) => state.players.find((p) => p.id === id);
const entityFor = (state, id) => state.entities.find((e) => e.id === id && e.hp > 0);
const owned = (state, id, predicate = () => true) => state.entities.filter((e) => e.ownerId === id && e.hp > 0 && predicate(e));
const mobileCount = (state, id) => owned(state, id, (e) => MOBILE.has(e.kind)).length;
const buildingCount = (state, id) => owned(state, id, (e) => BUILDING.has(e.kind)).length;
const queuedCount = (state, id) => owned(state, id, (e) => BUILDING.has(e.kind)).reduce((n, e) => n + e.queue.length, 0);
const affordable = (p, cost) => p.food >= cost.food && p.timber >= cost.timber;
const pay = (p, cost) => { p.food -= cost.food; p.timber -= cost.timber; };
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

function seedNumber(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return (seed >>> 0) || 0x6d2b79f5;
  let value = 2166136261;
  for (const char of String(seed ?? 'rts-prototype')) value = Math.imul(value ^ char.charCodeAt(0), 16777619) >>> 0;
  return value || 0x6d2b79f5;
}

function random(state) {
  let value = state.rngState;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  state.rngState = value >>> 0;
  return state.rngState;
}

function newEntity(state, ownerId, kind, x, y, complete = true) {
  const stats = STATS[kind];
  const entity = {
    id: `e${state.nextEntityId++}`, kind, ownerId, team: playerFor(state, ownerId).team,
    x: Math.round(x), y: Math.round(y), hp: complete ? stats.hp : 1, maxHp: stats.hp,
    complete, buildProgress: 0, buildTotal: complete ? 0 : RULES.buildTicks[kind],
    order: null, queue: [], cargo: { kind: null, amount: 0, capacity: RULES.cargoCapacity },
    gatherClock: 0, attackClock: 0, path: [], pathRevision: -1, pathTarget: null,
  };
  state.entities.push(entity);
  if (BUILDING.has(kind)) state.navRevision++;
  return entity;
}

export function createMatch({ seed = 12345, seats, maxTicks = RULES.maxTicks } = {}) {
  seats ??= [{ id: 'p1', name: 'You', team: 1, bot: false }, { id: 'p2', name: 'Practice rival', team: 2, bot: true }];
  if (!Array.isArray(seats) || seats.length !== 2) throw new Error('This prototype supports exactly two seats.');
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 1 || maxTicks > RULES.maxTicks) throw new Error('Invalid match duration.');
  const ids = new Set();
  const teams = new Set();
  const players = seats.map((seat) => {
    if (!seat || typeof seat.id !== 'string' || !seat.id || seat.id.length > 48 || ids.has(seat.id)) throw new Error('Invalid or duplicate player ID.');
    if (!Number.isSafeInteger(seat.team) || teams.has(seat.team)) throw new Error('Two distinct integer teams are required.');
    if (seat.participantKind !== undefined && !['human', 'agent'].includes(seat.participantKind)) throw new Error('Invalid participant kind.');
    ids.add(seat.id); teams.add(seat.team);
    return {
      id: seat.id, name: String(seat.name ?? seat.id).slice(0, 40), team: seat.team, bot: Boolean(seat.bot),
      participantKind: seat.bot ? 'agent' : (seat.participantKind ?? 'human'),
      food: RULES.startingResources.food, timber: RULES.startingResources.timber, score: 0,
      lastQueuedSeq: 0, lastAppliedSeq: 0, commandLedger: [], commandResults: [],
    };
  });
  const value = seedNumber(seed);
  const state = {
    version: 1, seed: value, rngState: value, tick: 0, tickRate: RULES.tickRate,
    width: RULES.width, height: RULES.height, maxTicks, phase: 'playing', result: null,
    nextEntityId: 1, navRevision: 0, players, entities: [], pendingCommands: [], deposits: [],
    sites: [176, 400, 624].map((y, index) => ({
      id: `site-${index + 1}`, x: 640, y, ownerTeam: null, capturingTeam: null,
      captureProgress: 0, captureTicks: RULES.captureTicks, contested: false, scoreClock: 0,
    })),
  };
  const resourceAmounts = [2200 + random(state) % 400, 2600 + random(state) % 400];
  for (let i = 0; i < 2; i++) {
    const player = players[i], x = i ? 1120 : 160, direction = i ? -1 : 1;
    newEntity(state, player.id, 'hall', x, 400);
    newEntity(state, player.id, 'worker', x + direction * 74, 348);
    newEntity(state, player.id, 'worker', x + direction * 88, 400);
    newEntity(state, player.id, 'worker', x + direction * 74, 452);
    newEntity(state, player.id, 'spear', x + direction * 120, 402);
    state.deposits.push(
      { id: `food-${i + 1}`, kind: 'food', x: i ? 1050 : 230, y: 205, remaining: resourceAmounts[0] },
      { id: `timber-${i + 1}`, kind: 'timber', x: i ? 1140 : 140, y: 625, remaining: resourceAmounts[1] },
    );
  }
  return state;
}

function visionSources(state, playerId) {
  const player = playerFor(state, playerId);
  if (!player) return [];
  return state.entities.filter((e) => e.team === player.team && e.hp > 0).map((e) => ({
    x: e.x, y: e.y, radius: e.complete ? STATS[e.kind].vision : 85,
  }));
}

function visibleTo(state, playerId, entity) {
  const player = playerFor(state, playerId);
  return Boolean(player && (entity.team === player.team || visionSources(state, playerId).some((v) => distance2(v, entity) <= sq(v.radius))));
}

function pointVisibleTo(state, playerId, point) {
  return visionSources(state, playerId).some((v) => distance2(v, point) <= sq(v.radius));
}

function normalizeCommand(state, playerId, command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) return { error: 'invalid_command' };
  const kind = command.kind;
  const coord = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
  let units;
  if (['move', 'gather', 'attack', 'stop'].includes(kind)) {
    if (!Array.isArray(command.unitIds) || command.unitIds.length < 1 || command.unitIds.length > RULES.mobileCap) return { error: 'invalid_selection' };
    if (command.unitIds.some((id) => typeof id !== 'string')) return { error: 'invalid_selection' };
    const ids = [...new Set(command.unitIds)];
    units = ids.map((id) => entityFor(state, id));
    if (units.some((e) => !e || e.ownerId !== playerId || !MOBILE.has(e.kind))) return { error: 'not_your_unit' };
    if (kind === 'move') {
      if (!coord(command.x, RULES.width) || !coord(command.y, RULES.height)) return { error: 'invalid_position' };
      return { command: { kind, unitIds: ids, x: Math.round(command.x), y: Math.round(command.y) } };
    }
    if (kind === 'gather') {
      if (units.some((e) => e.kind !== 'worker')) return { error: 'workers_required' };
      if (!state.deposits.some((d) => d.id === command.depositId)) return { error: 'invalid_deposit' };
      return { command: { kind, unitIds: ids, depositId: command.depositId } };
    }
    if (kind === 'attack') {
      const target = entityFor(state, command.targetId);
      if (!target || target.team === playerFor(state, playerId).team || !visibleTo(state, playerId, target)) return { error: 'target_not_visible' };
      return { command: { kind, unitIds: ids, targetId: target.id } };
    }
    return { command: { kind, unitIds: ids } };
  }
  if (kind === 'build') {
    const worker = entityFor(state, command.workerId);
    if (!worker || worker.ownerId !== playerId || worker.kind !== 'worker') return { error: 'worker_required' };
    if (!Object.hasOwn(COMMAND_COSTS.build, command.buildingKind)) return { error: 'invalid_building' };
    if (!coord(command.x, RULES.width) || !coord(command.y, RULES.height)) return { error: 'invalid_position' };
    return { command: { kind, workerId: worker.id, buildingKind: command.buildingKind, x: Math.round(command.x / CELL) * CELL, y: Math.round(command.y / CELL) * CELL } };
  }
  if (kind === 'train') {
    const building = entityFor(state, command.buildingId);
    if (!building || building.ownerId !== playerId || !BUILDING.has(building.kind)) return { error: 'not_your_building' };
    if (!Object.hasOwn(COMMAND_COSTS.train, command.unitKind)) return { error: 'invalid_unit' };
    if ((command.unitKind === 'worker' && building.kind !== 'hall') || (command.unitKind !== 'worker' && building.kind !== 'barracks')) return { error: 'wrong_production_building' };
    return { command: { kind, buildingId: building.id, unitKind: command.unitKind } };
  }
  return { error: 'unknown_command' };
}

export function enqueueCommand(state, { playerId, seq, executeTick, command } = {}) {
  if (state.phase !== 'playing') return { ok: false, error: 'match_finished' };
  const player = playerFor(state, playerId);
  if (!player) return { ok: false, error: 'unknown_player' };
  if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, error: 'invalid_sequence' };
  const rawFingerprint = stableStringify(command);
  if (seq <= player.lastQueuedSeq) {
    const previous = player.commandLedger.find((entry) => entry.seq === seq);
    return previous && previous.fingerprint === rawFingerprint ? { ok: true } : { ok: false, error: 'stale_or_conflicting_sequence' };
  }
  if (!Number.isSafeInteger(executeTick) || executeTick <= state.tick || executeTick > state.tick + RULES.tickRate) return { ok: false, error: 'invalid_execution_tick' };
  if (state.pendingCommands.filter((c) => c.playerId === playerId).length >= 64) return { ok: false, error: 'command_queue_full' };
  const normalized = normalizeCommand(state, playerId, command);
  if (normalized.error) return { ok: false, error: normalized.error };
  player.lastQueuedSeq = seq;
  player.commandLedger.push({ seq, fingerprint: rawFingerprint });
  if (player.commandLedger.length > 256) player.commandLedger.shift();
  state.pendingCommands.push({ playerId, seq, executeTick, command: normalized.command });
  return { ok: true };
}

function clearPath(entity) { entity.path = []; entity.pathTarget = null; entity.pathRevision = -1; }

function validBuildingPosition(state, worker, kind, point) {
  const radius = STATS[kind].radius;
  if (point.x < radius + 8 || point.x > RULES.width - radius - 8 || point.y < radius + 8 || point.y > RULES.height - radius - 8) return false;
  if (distance2(worker, point) > sq(240)) return false;
  if (!visionSources(state, worker.ownerId).some((v) => distance2(v, point) <= sq(v.radius))) return false;
  if (state.entities.some((e) => e.hp > 0 && BUILDING.has(e.kind) && distance2(e, point) < sq(radius + STATS[e.kind].radius + 14))) return false;
  if (state.entities.some((e) => e.hp > 0 && MOBILE.has(e.kind) && distance2(e, point) < sq(radius + STATS[e.kind].radius + 5))) return false;
  if (state.deposits.some((d) => distance2(d, point) < sq(radius + 32))) return false;
  if (state.sites.some((s) => distance2(s, point) < sq(radius + 28))) return false;
  return true;
}

function applyCommand(state, envelope) {
  const { playerId, seq, command } = envelope, player = playerFor(state, playerId);
  const checked = normalizeCommand(state, playerId, command);
  let error = checked.error;
  if (!error) {
    const c = checked.command;
    if (c.kind === 'build') {
      const worker = entityFor(state, c.workerId), cost = COMMAND_COSTS.build[c.buildingKind];
      const existing = state.entities.find((e) => e.ownerId === playerId && e.kind === c.buildingKind && !e.complete && distance2(e, c) <= sq(12));
      if (existing) {
        worker.order = { kind: 'build', targetId: existing.id }; clearPath(worker);
      } else if (buildingCount(state, playerId) >= RULES.buildingCap) error = 'building_cap';
      else if (!affordable(player, cost)) error = 'insufficient_resources';
      else if (!validBuildingPosition(state, worker, c.buildingKind, c)) error = 'invalid_building_position';
      else {
        pay(player, cost);
        const building = newEntity(state, playerId, c.buildingKind, c.x, c.y, false);
        worker.order = { kind: 'build', targetId: building.id };
        clearPath(worker);
      }
    } else if (c.kind === 'train') {
      const building = entityFor(state, c.buildingId), cost = COMMAND_COSTS.train[c.unitKind];
      if (!building.complete) error = 'building_incomplete';
      else if (building.queue.length >= 5) error = 'production_queue_full';
      else if (mobileCount(state, playerId) + queuedCount(state, playerId) >= RULES.mobileCap) error = 'mobile_cap';
      else if (!affordable(player, cost)) error = 'insufficient_resources';
      else {
        pay(player, cost);
        building.queue.push({ kind: c.unitKind, remainingTicks: RULES.trainTicks[c.unitKind], totalTicks: RULES.trainTicks[c.unitKind] });
      }
    } else {
      for (const id of c.unitIds) {
        const unit = entityFor(state, id);
        clearPath(unit);
        if (c.kind === 'stop') unit.order = null;
        if (c.kind === 'move') unit.order = { kind: 'move', x: clamp(c.x, 12, RULES.width - 12), y: clamp(c.y, 12, RULES.height - 12) };
        if (c.kind === 'gather') unit.order = { kind: 'gather', targetId: c.depositId };
        if (c.kind === 'attack') {
          const target = entityFor(state, c.targetId);
          unit.order = { kind: 'attack', targetId: c.targetId, x: target.x, y: target.y };
        }
      }
    }
  }
  player.lastAppliedSeq = Math.max(player.lastAppliedSeq, seq);
  player.commandResults.push(error ? { seq, ok: false, error } : { seq, ok: true });
  if (player.commandResults.length > 24) player.commandResults.shift();
}

function positionOpen(state, x, y, radius) {
  if (x < radius || x > RULES.width - radius || y < radius || y > RULES.height - radius) return false;
  return !state.entities.some((e) => e.hp > 0 && BUILDING.has(e.kind) && sq(e.x - x) + sq(e.y - y) < sq(STATS[e.kind].radius + radius + 3));
}

function gridFor(state, radius) {
  let cache = navigationCache.get(state);
  if (!cache || cache.revision !== state.navRevision) {
    cache = { revision: state.navRevision, grids: new Map() };
    navigationCache.set(state, cache);
  }
  if (!cache.grids.has(radius)) {
    const grid = new Uint8Array(COLS * ROWS);
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) grid[y * COLS + x] = positionOpen(state, x * CELL + CELL / 2, y * CELL + CELL / 2, radius) ? 0 : 1;
    cache.grids.set(radius, grid);
  }
  return cache.grids.get(radius);
}

function pathTo(state, unit, target, range) {
  const radius = STATS[unit.kind].radius, grid = gridFor(state, radius);
  const sx = clamp(Math.floor(unit.x / CELL), 0, COLS - 1), sy = clamp(Math.floor(unit.y / CELL), 0, ROWS - 1);
  const tx = clamp(Math.floor(target.x / CELL), 0, COLS - 1), ty = clamp(Math.floor(target.y / CELL), 0, ROWS - 1);
  const start = sy * COLS + sx, previous = new Int32Array(COLS * ROWS).fill(-2), queue = new Int32Array(COLS * ROWS);
  queue[0] = start; previous[start] = -1;
  let read = 0, write = 1, found = -1;
  while (read < write) {
    const index = queue[read++], x = index % COLS, y = Math.floor(index / COLS);
    const center = { x: x * CELL + CELL / 2, y: y * CELL + CELL / 2 };
    if ((range <= 5 && x === tx && y === ty) || (range > 5 && distance2(center, target) <= sq(range))) { found = index; break; }
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) continue;
      const next = ny * COLS + nx;
      if (previous[next] !== -2 || grid[next]) continue;
      previous[next] = index; queue[write++] = next;
    }
  }
  if (found < 0) return null;
  const path = [];
  for (let index = found; index !== start; index = previous[index]) path.push({ x: index % COLS * CELL + CELL / 2, y: Math.floor(index / COLS) * CELL + CELL / 2 });
  path.reverse();
  if (range <= 5 && positionOpen(state, target.x, target.y, radius)) path.push({ x: target.x, y: target.y });
  return path;
}

function moveToward(state, unit, target, range = 3) {
  if (distance2(unit, target) <= sq(range)) return true;
  if (!unit.pathTarget || unit.pathRevision !== state.navRevision || distance2(unit.pathTarget, target) > sq(18) || unit.pathTarget.range !== range) {
    unit.path = pathTo(state, unit, target, range) ?? [];
    unit.pathTarget = { x: target.x, y: target.y, range };
    unit.pathRevision = state.navRevision;
  }
  const waypoint = unit.path[0] ?? target;
  const dx = waypoint.x - unit.x, dy = waypoint.y - unit.y, distance = Math.sqrt(dx * dx + dy * dy);
  if (!distance) { unit.path.shift(); return distance2(unit, target) <= sq(range); }
  const speed = STATS[unit.kind].speed;
  const nx = distance <= speed ? waypoint.x : unit.x + Math.round(dx / distance * speed);
  const ny = distance <= speed ? waypoint.y : unit.y + Math.round(dy / distance * speed);
  if (positionOpen(state, nx, ny, STATS[unit.kind].radius)) { unit.x = nx; unit.y = ny; }
  else { clearPath(unit); return false; }
  if (unit.x === waypoint.x && unit.y === waypoint.y && unit.path.length) unit.path.shift();
  return distance2(unit, target) <= sq(range);
}

function nearest(items, point) {
  return items.slice().sort((a, b) => distance2(a, point) - distance2(b, point) || compareId(a, b))[0] ?? null;
}

function visibleEnemies(state, ownerId) {
  const player = playerFor(state, ownerId);
  return state.entities.filter((e) => e.hp > 0 && e.team !== player.team && visibleTo(state, ownerId, e));
}

function findSpawn(state, building, kind) {
  const r = STATS[building.kind].radius + 32;
  const points = [[r, 0], [r, 32], [0, r], [-r, 0], [0, -r], [-r, -32], [r + 20, -32], [-r - 20, 32]];
  for (const [dx, dy] of points) {
    const x = building.x + dx, y = building.y + dy;
    if (positionOpen(state, x, y, STATS[kind].radius) && !state.entities.some((e) => MOBILE.has(e.kind) && distance2(e, { x, y }) < sq(13))) return { x, y };
  }
  return null;
}

function advanceProduction(state) {
  for (const building of state.entities.slice()) {
    if (!BUILDING.has(building.kind) || !building.complete || !building.queue.length || building.hp <= 0) continue;
    const production = building.queue[0];
    production.remainingTicks = Math.max(0, production.remainingTicks - 1);
    if (!production.remainingTicks && mobileCount(state, building.ownerId) < RULES.mobileCap) {
      const point = findSpawn(state, building, production.kind);
      if (point) { newEntity(state, building.ownerId, production.kind, point.x, point.y); building.queue.shift(); }
    }
  }
}

function workAndMove(state) {
  for (const unit of state.entities.slice()) {
    if (!MOBILE.has(unit.kind) || unit.hp <= 0) continue;
    const order = unit.order;
    if (order?.kind === 'gather') {
      const deposit = state.deposits.find((d) => d.id === order.targetId);
      if (!deposit) { unit.order = null; continue; }
      const returning = unit.cargo.amount >= unit.cargo.capacity || (!deposit.remaining && unit.cargo.amount > 0) || (unit.cargo.amount > 0 && unit.cargo.kind !== deposit.kind);
      if (returning) {
        const hall = nearest(owned(state, unit.ownerId, (e) => e.kind === 'hall' && e.complete), unit);
        if (hall && moveToward(state, unit, hall, STATS.hall.radius + 34)) {
          playerFor(state, unit.ownerId)[unit.cargo.kind] += unit.cargo.amount;
          unit.cargo = { kind: null, amount: 0, capacity: RULES.cargoCapacity };
          unit.gatherClock = 0; clearPath(unit);
        }
      } else if (!deposit.remaining) { unit.order = null; }
      else if (moveToward(state, unit, deposit, 34)) {
        unit.gatherClock++;
        if (unit.gatherClock >= RULES.gatherTicks) {
          unit.gatherClock = 0;
          const amount = Math.min(RULES.gatherAmount, unit.cargo.capacity - unit.cargo.amount, deposit.remaining);
          unit.cargo.kind = deposit.kind; unit.cargo.amount += amount; deposit.remaining -= amount;
        }
      }
    } else if (order?.kind === 'build') {
      const building = entityFor(state, order.targetId);
      if (!building || building.ownerId !== unit.ownerId || building.complete) { unit.order = null; continue; }
      if (moveToward(state, unit, building, STATS[building.kind].radius + 32)) {
        const before = Math.floor(building.maxHp * building.buildProgress / building.buildTotal);
        building.buildProgress++;
        const after = Math.floor(building.maxHp * building.buildProgress / building.buildTotal);
        building.hp = Math.min(building.maxHp, building.hp + after - before);
        if (building.buildProgress >= building.buildTotal) { building.complete = true; unit.order = null; }
      }
    } else if (order?.kind === 'move') {
      if (moveToward(state, unit, order, 3)) { unit.order = null; clearPath(unit); }
    } else if (order?.kind === 'attack') {
      const target = entityFor(state, order.targetId);
      if (!target || !visibleTo(state, unit.ownerId, target)) {
        unit.order = { kind: 'move', x: order.x, y: order.y }; clearPath(unit);
      } else {
        order.x = target.x; order.y = target.y;
        moveToward(state, unit, target, STATS[unit.kind].range + STATS[target.kind].radius - 2);
      }
    } else if (unit.kind !== 'worker') {
      const enemy = nearest(visibleEnemies(state, unit.ownerId).filter((e) => distance2(e, unit) <= sq(190)), unit);
      if (enemy) moveToward(state, unit, enemy, STATS[unit.kind].range + STATS[enemy.kind].radius - 2);
    }
  }
}

function combat(state) {
  const damage = new Map();
  for (const attacker of state.entities) {
    if (!attacker.complete || attacker.hp <= 0) continue;
    attacker.attackClock = Math.max(0, attacker.attackClock - 1);
    if (attacker.attackClock || !STATS[attacker.kind].damage) continue;
    if (attacker.kind === 'worker' && attacker.order?.kind !== 'attack') continue;
    const eligible = visibleEnemies(state, attacker.ownerId).filter((e) => distance2(attacker, e) <= sq(STATS[attacker.kind].range + STATS[e.kind].radius));
    const explicit = attacker.order?.kind === 'attack' ? eligible.find((e) => e.id === attacker.order.targetId) : null;
    const target = explicit ?? nearest(eligible, attacker);
    if (!target) continue;
    const amount = STATS[attacker.kind].damage + (attacker.kind === 'archer' && target.kind === 'spear' ? 2 : 0);
    damage.set(target.id, (damage.get(target.id) ?? 0) + amount);
    attacker.attackClock = STATS[attacker.kind].cooldown;
  }
  for (const entity of state.entities) entity.hp -= damage.get(entity.id) ?? 0;
  if (state.entities.some((e) => e.hp <= 0 && BUILDING.has(e.kind))) state.navRevision++;
  state.entities = state.entities.filter((e) => e.hp > 0);
}

function capture(state) {
  for (const site of state.sites) {
    const teams = [...new Set(state.entities.filter((e) => (e.kind === 'spear' || e.kind === 'archer') && distance2(e, site) <= sq(RULES.captureRadius)).map((e) => e.team))].sort((a, b) => a - b);
    site.contested = teams.length > 1;
    // Both teams contesting pauses existing capture and score clocks.
    if (site.contested) continue;
    let justCaptured = false;
    if (teams.length === 1 && teams[0] !== site.ownerTeam) {
      const team = teams[0];
      site.captureProgress = site.capturingTeam === team ? site.captureProgress + 1 : 1;
      site.capturingTeam = team;
      if (site.captureProgress >= RULES.captureTicks) {
        site.ownerTeam = team; site.capturingTeam = null; site.captureProgress = 0;
        site.scoreClock = 0; justCaptured = true;
      }
    } else { site.capturingTeam = null; site.captureProgress = 0; }
    const uncontestedOwner = site.ownerTeam !== null && !site.contested && site.capturingTeam === null;
    if (uncontestedOwner && !justCaptured) {
      site.scoreClock++;
      if (site.scoreClock >= RULES.scoreIntervalTicks) {
        site.scoreClock = 0;
        for (const p of state.players) if (p.team === site.ownerTeam) p.score++;
      }
    }
  }
}

function finishIfNeeded(state) {
  const survivingTeams = [...new Set(state.entities.filter((e) => e.kind === 'hall' || MOBILE.has(e.kind) || (e.complete && e.queue.length > 0)).map((e) => e.team))];
  if (survivingTeams.length < 2) {
    state.phase = 'finished';
    state.result = { winnerTeam: survivingTeams[0] ?? null, reason: survivingTeams.length ? 'elimination' : 'draw', tick: state.tick };
    return;
  }
  const highest = Math.max(...state.players.map((p) => p.score));
  if (highest >= RULES.scoreToWin || state.tick >= state.maxTicks) {
    const leaders = state.players.filter((p) => p.score === highest);
    state.phase = 'finished';
    state.result = { winnerTeam: leaders.length === 1 ? leaders[0].team : null, reason: leaders.length === 1 ? highest >= RULES.scoreToWin ? 'score' : 'time' : 'draw', tick: state.tick };
  }
}

function botCommands(state) {
  if (state.tick % RULES.tickRate) return;
  for (const player of state.players.filter((p) => p.bot)) {
    const issue = (command) => enqueueCommand(state, { playerId: player.id, seq: player.lastQueuedSeq + 1, executeTick: state.tick + 1, command });
    const workers = owned(state, player.id, (e) => e.kind === 'worker');
    const hall = owned(state, player.id, (e) => e.kind === 'hall')[0];
    const barracks = owned(state, player.id, (e) => e.kind === 'barracks')[0];
    if (hall && !barracks && player.timber >= COMMAND_COSTS.build.barracks.timber && workers.length) {
      const worker = nearest(workers.filter((w) => w.order?.kind !== 'build'), { x: hall.x < 640 ? hall.x + 140 : hall.x - 140, y: 500 });
      if (worker) issue({ kind: 'build', workerId: worker.id, buildingKind: 'barracks', x: hall.x < 640 ? hall.x + 140 : hall.x - 140, y: 500 });
    }
    for (let i = 0; i < workers.length; i++) {
      const worker = workers[i];
      if (worker.order || state.pendingCommands.some((c) => c.playerId === player.id && c.command.workerId === worker.id)) continue;
      const kind = i % 3 === 0 ? 'timber' : 'food';
      const deposit = nearest(state.deposits.filter((d) => d.kind === kind && (!pointVisibleTo(state, player.id, d) || d.remaining > 0)), worker);
      if (deposit) issue({ kind: 'gather', unitIds: [worker.id], depositId: deposit.id });
    }
    if (hall && workers.length + hall.queue.filter((q) => q.kind === 'worker').length < 5 && hall.queue.length < 2 && affordable(player, COMMAND_COSTS.train.worker)) issue({ kind: 'train', buildingId: hall.id, unitKind: 'worker' });
    if (barracks?.complete && barracks.queue.length < 2 && mobileCount(state, player.id) + queuedCount(state, player.id) < RULES.mobileCap) {
      const kind = random(state) % 3 === 0 ? 'archer' : 'spear';
      if (affordable(player, COMMAND_COSTS.train[kind])) issue({ kind: 'train', buildingId: barracks.id, unitKind: kind });
    }
    for (const unit of owned(state, player.id, (e) => e.kind === 'spear' || e.kind === 'archer')) {
      const enemy = nearest(visibleEnemies(state, player.id).filter((e) => distance2(e, unit) < sq(250)), unit);
      if (enemy) {
        if (unit.order?.kind !== 'attack' || unit.order.targetId !== enemy.id) issue({ kind: 'attack', unitIds: [unit.id], targetId: enemy.id });
      } else if (!unit.order) {
        // Hold an unowned site for the full capture period instead of choosing
        // a new destination each time the one-second bot decision runs.
        const holding = state.sites.some((s) => s.ownerTeam !== player.team && distance2(unit, s) <= sq(RULES.captureRadius - 6));
        if (holding) continue;
        const options = state.sites.filter((s) => s.ownerTeam !== player.team);
        const site = options.length ? options[random(state) % options.length] : state.sites[1];
        if (distance2(unit, site) > sq(30)) issue({ kind: 'move', unitIds: [unit.id], x: site.x + (Number(unit.id.slice(1)) % 3 - 1) * 18, y: site.y });
      }
    }
  }
}

export function step(state, ticks = 1) {
  if (!Number.isSafeInteger(ticks) || ticks < 0 || ticks > 100000) throw new Error('Invalid step count.');
  for (let i = 0; i < ticks && state.phase === 'playing'; i++) {
    state.tick++;
    const ready = state.pendingCommands.filter((c) => c.executeTick <= state.tick).sort((a, b) => a.executeTick - b.executeTick || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0) || a.seq - b.seq);
    state.pendingCommands = state.pendingCommands.filter((c) => c.executeTick > state.tick);
    for (const command of ready) applyCommand(state, command);
    advanceProduction(state);
    workAndMove(state);
    combat(state);
    capture(state);
    finishIfNeeded(state);
    if (state.phase === 'playing') botCommands(state);
  }
  return state;
}

export function snapshotFor(state, playerId) {
  const player = playerFor(state, playerId);
  if (!player) throw new Error('Unknown player.');
  const entities = state.entities.filter((e) => visibleTo(state, playerId, e)).map((e) => {
    const base = {
      id: e.id, kind: e.kind, ownerId: e.ownerId, team: e.team, x: e.x, y: e.y,
      hp: e.hp, maxHp: e.maxHp, complete: e.complete, buildProgress: e.buildProgress, buildTotal: e.buildTotal,
    };
    if (e.ownerId === playerId) {
      base.order = e.order ? { ...e.order } : null;
      base.queue = e.queue.map((q) => ({ ...q }));
      base.cargo = { ...e.cargo };
    }
    return base;
  });
  return {
    protocol: 1, tick: state.tick, tickRate: RULES.tickRate, phase: state.phase,
    width: RULES.width, height: RULES.height, remainingTicks: Math.max(0, state.maxTicks - state.tick),
    result: state.result ? { ...state.result } : null,
    self: {
      playerId: player.id, team: player.team, food: player.food, timber: player.timber,
      mobileCount: mobileCount(state, playerId), mobileCap: RULES.mobileCap,
      queuedMobileCount: queuedCount(state, playerId), buildingCount: buildingCount(state, playerId), buildingCap: RULES.buildingCap,
      lastQueuedSeq: player.lastQueuedSeq, lastAppliedSeq: player.lastAppliedSeq,
    },
    players: state.players.map((p) => ({ id: p.id, name: p.name, team: p.team, score: p.score, bot: p.bot, participantKind: p.participantKind ?? (p.bot ? 'agent' : 'human') })),
    entities,
    deposits: state.deposits.map((d) => ({ ...d, remaining: pointVisibleTo(state, playerId, d) ? d.remaining : null })),
    sites: state.sites.map(({ scoreClock, ...site }) => ({ ...site })),
    vision: visionSources(state, playerId),
    commandResults: player.commandResults.map((r) => ({ ...r })),
  };
}

function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function canonicalState(state) { return stableStringify(state); }
