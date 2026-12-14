import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, enqueueCommand, step, snapshotFor, canonicalState, RULES, COMMAND_COSTS } from '../shared/sim.mjs';

const seats = [
  { id: 'p1', name: 'First', team: 1, bot: false },
  { id: 'p2', name: 'Second', team: 2, bot: false },
];
const fresh = (options = {}) => createMatch({ seed: 1234, seats, ...options });
const player = (s, id = 'p1') => s.players.find((p) => p.id === id);
const units = (s, id = 'p1', kind) => s.entities.filter((e) => e.ownerId === id && (!kind || e.kind === kind));
const send = (s, command, id = 'p1') => enqueueCommand(s, {
  playerId: id, seq: player(s, id).lastQueuedSeq + 1, executeTick: s.tick + 1, command,
});

test('rejects unsupported seat counts and invalid match durations', () => {
  assert.throws(() => createMatch({ seats: [...seats, { id: 'p3', name: 'Third', team: 3 }] }), /two seats/);
  assert.throws(() => fresh({ maxTicks: 0 }), /duration/);
  assert.throws(() => fresh({ seats: [seats[0], seats[0]] }), /duplicate/);
});

test('declared remote agents are labeled without enabling the built-in bot', () => {
  const s = fresh({ seats: [seats[0], { ...seats[1], participantKind: 'agent', bot: false }] });
  const original = units(s, 'p2').map((unit) => [unit.id, unit.x, unit.y]);
  step(s, 100);
  assert.deepEqual(units(s, 'p2').map((unit) => [unit.id, unit.x, unit.y]), original);
  assert.equal(player(s, 'p2').lastQueuedSeq, 0, 'no autonomous orders are injected for a remote agent');
  assert.deepEqual(snapshotFor(s, 'p1').players.map((p) => [p.participantKind, p.bot]), [['human', false], ['agent', false]]);
  assert.equal(snapshotFor(createMatch(), 'p1').players[1].bot, true);
  assert.equal(snapshotFor(createMatch(), 'p1').players[1].participantKind, 'agent');
  assert.throws(() => fresh({ seats: [seats[0], { ...seats[1], participantKind: 'unknown' }] }), /participant kind/);
});

test('unauthorized, hidden-target, non-finite and invalid-sequence commands do not mutate state', () => {
  const s = fresh(), own = units(s, 'p1', 'worker')[0], enemy = units(s, 'p2', 'spear')[0];
  const before = canonicalState(s);
  assert.equal(send(s, { kind: 'move', unitIds: [enemy.id], x: 640, y: 400 }).error, 'not_your_unit');
  assert.equal(send(s, { kind: 'attack', unitIds: [own.id], targetId: enemy.id }).error, 'target_not_visible');
  assert.equal(send(s, { kind: 'move', unitIds: [own.id], x: NaN, y: 400 }).error, 'invalid_position');
  assert.equal(enqueueCommand(s, { playerId: 'p1', seq: -1, executeTick: 1, command: { kind: 'stop', unitIds: [own.id] } }).error, 'invalid_sequence');
  assert.equal(canonicalState(s), before);
});

test('duplicate paid command is applied once; conflicting reuse is rejected', () => {
  const s = fresh(), hall = units(s, 'p1', 'hall')[0];
  const command = { kind: 'train', buildingId: hall.id, unitKind: 'worker' };
  const envelope = { playerId: 'p1', seq: 1, executeTick: 1, command };
  assert.equal(enqueueCommand(s, envelope).ok, true);
  assert.equal(enqueueCommand(s, envelope).ok, true);
  assert.equal(player(s).food, RULES.startingResources.food, 'queued is not executed');
  step(s, RULES.trainTicks.worker);
  assert.equal(units(s, 'p1', 'worker').length, 4);
  assert.equal(player(s).food, RULES.startingResources.food - COMMAND_COSTS.train.worker.food);
  assert.equal(hall.queue.length, 0);
  assert.equal(enqueueCommand(s, envelope).ok, true);
  assert.equal(enqueueCommand(s, { ...envelope, command: { ...command, unitKind: 'spear' } }).ok, false);
  step(s, 20);
  assert.equal(units(s, 'p1', 'worker').length, 4);
});

test('execution-time resource validation prevents overspending queued purchases', () => {
  const s = fresh(), hall = units(s, 'p1', 'hall')[0];
  player(s).food = COMMAND_COSTS.train.worker.food;
  const command = { kind: 'train', buildingId: hall.id, unitKind: 'worker' };
  assert.equal(send(s, command).ok, true);
  assert.equal(send(s, command).ok, true);
  step(s);
  assert.equal(player(s).food, 0);
  assert.equal(hall.queue.length, 1);
  assert.equal(player(s).commandResults.at(-1).error, 'insufficient_resources');
});

test('refresh view exposes an accepted pending sequence before its execution', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[0];
  assert.equal(snapshotFor(s, 'p1').self.lastQueuedSeq, 0);
  assert.equal(send(s, { kind: 'move', unitIds: [worker.id], x: 400, y: 300 }).ok, true);
  const pendingView = snapshotFor(s, 'p1');
  assert.equal(pendingView.self.lastQueuedSeq, 1);
  assert.equal(pendingView.self.lastAppliedSeq, 0);
  assert.equal(enqueueCommand(s, {
    playerId: 'p1', seq: pendingView.self.lastQueuedSeq + 1, executeTick: s.tick + 1,
    command: { kind: 'stop', unitIds: [worker.id] },
  }).ok, true);
  assert.equal(snapshotFor(s, 'p1').self.lastQueuedSeq, 2);
  step(s);
  assert.equal(snapshotFor(s, 'p1').self.lastQueuedSeq, 2);
  assert.equal(snapshotFor(s, 'p1').self.lastAppliedSeq, 2);
});

test('workers carry finite resources and must return them to a hall', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[0], deposit = s.deposits.find((d) => d.id === 'food-1');
  worker.x = deposit.x; worker.y = deposit.y + 24;
  const total = player(s).food + deposit.remaining;
  assert.equal(send(s, { kind: 'gather', unitIds: [worker.id], depositId: deposit.id }).ok, true);
  step(s, RULES.gatherTicks);
  assert.equal(worker.cargo.amount, RULES.gatherAmount);
  assert.equal(player(s).food, RULES.startingResources.food, 'carried food is not spendable');
  let deposited = false;
  for (let i = 0; i < 500; i++) {
    step(s);
    assert.equal(player(s).food + worker.cargo.amount + deposit.remaining, total);
    if (player(s).food > RULES.startingResources.food) { deposited = true; break; }
  }
  assert.equal(deposited, true);
  assert.equal(player(s).food, RULES.startingResources.food + RULES.cargoCapacity);
  assert.equal(worker.cargo.amount, 0);
});

test('construction needs a worker, can resume, and pays for one foundation only', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[0];
  const command = { kind: 'build', workerId: worker.id, buildingKind: 'barracks', x: 320, y: 500 };
  assert.equal(send(s, command).ok, true); step(s);
  const building = units(s, 'p1', 'barracks')[0];
  assert.ok(building); assert.equal(building.complete, false);
  assert.equal(player(s).timber, RULES.startingResources.timber - COMMAND_COSTS.build.barracks.timber);
  assert.equal(send(s, { kind: 'stop', unitIds: [worker.id] }).ok, true); step(s);
  const progress = building.buildProgress;
  step(s, 60); assert.equal(building.buildProgress, progress);
  assert.equal(send(s, command).ok, true);
  for (let i = 0; i < 800 && !building.complete; i++) step(s);
  assert.equal(building.complete, true);
  assert.equal(units(s, 'p1', 'barracks').length, 1);
  assert.equal(player(s).timber, RULES.startingResources.timber - COMMAND_COSTS.build.barracks.timber);
});

test('a foundation cannot trap a worker by being placed on top of it', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[1], before = player(s).timber;
  assert.equal(send(s, { kind: 'build', workerId: worker.id, buildingKind: 'tower', x: worker.x, y: worker.y }).ok, true);
  step(s);
  assert.equal(player(s).commandResults.at(-1).error, 'invalid_building_position');
  assert.equal(player(s).timber, before);
  assert.equal(units(s, 'p1', 'tower').length, 0);
});

test('mobile cap includes queued production and refuses the next paid unit', () => {
  const s = fresh(), hall = units(s, 'p1', 'hall')[0];
  player(s).food = 5000;
  for (let i = 0; i < 20; i++) {
    units(s).filter((e) => e.kind !== 'hall').forEach((e, n) => { e.x = 70 + n % 6 * 32; e.y = 70 + Math.floor(n / 6) * 32; e.order = null; });
    assert.equal(send(s, { kind: 'train', buildingId: hall.id, unitKind: 'worker' }).ok, true);
    step(s, RULES.trainTicks.worker);
  }
  assert.equal(snapshotFor(s, 'p1').self.mobileCount, RULES.mobileCap);
  const before = player(s).food;
  assert.equal(send(s, { kind: 'train', buildingId: hall.id, unitKind: 'worker' }).ok, true);
  step(s);
  assert.equal(player(s).commandResults.at(-1).error, 'mobile_cap');
  assert.equal(player(s).food, before);
  assert.equal(snapshotFor(s, 'p1').self.mobileCount, RULES.mobileCap);
});

test('unfinished buildings count toward the building cap and cannot spend past it', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[0];
  player(s).timber = 5000;
  const points = [[80, 80], [200, 80], [320, 80], [440, 80], [80, 320], [320, 320], [440, 320], [80, 520], [200, 520], [320, 640], [440, 640]];
  for (const [x, y] of points) {
    worker.x = x + 65; worker.y = y; worker.order = null;
    assert.equal(send(s, { kind: 'build', workerId: worker.id, buildingKind: 'tower', x, y }).ok, true);
    step(s);
    assert.equal(player(s).commandResults.at(-1).ok, true);
  }
  assert.equal(snapshotFor(s, 'p1').self.buildingCount, RULES.buildingCap);
  const before = player(s).timber;
  worker.x = 460; worker.y = 520;
  assert.equal(send(s, { kind: 'build', workerId: worker.id, buildingKind: 'tower', x: 520, y: 520 }).ok, true);
  step(s);
  assert.equal(player(s).commandResults.at(-1).error, 'building_cap');
  assert.equal(player(s).timber, before);
});

test('only military units capture; contested capture and score clocks pause', () => {
  const s = fresh(), site = s.sites[0], worker = units(s, 'p1', 'worker')[0];
  worker.x = site.x; worker.y = site.y;
  step(s, RULES.captureTicks + 1);
  assert.equal(site.ownerTeam, null); assert.equal(site.captureProgress, 0);
  const first = units(s, 'p1', 'spear')[0], second = units(s, 'p2', 'spear')[0];
  first.x = site.x; first.y = site.y; first.attackClock = 100000;
  step(s, 150); assert.equal(site.captureProgress, 150);
  second.x = site.x + 15; second.y = site.y; second.attackClock = 100000;
  step(s, 40);
  assert.equal(site.contested, true); assert.equal(site.captureProgress, 150);
  second.x = 1090; second.y = 300; second.order = null;
  step(s, 250); assert.equal(site.ownerTeam, 1); assert.equal(player(s).score, 0);
  step(s, 100); assert.equal(player(s).score, 1);
  step(s, 50); assert.equal(site.scoreClock, 50);
  second.x = site.x + 15; second.y = site.y;
  step(s, 20); assert.equal(site.scoreClock, 50); assert.equal(player(s).score, 1);
  second.x = 1090; second.y = 300; second.order = null;
  step(s, 50); assert.equal(player(s).score, 2);
});

test('combat resolves damage and a surviving army continues after hall loss', () => {
  const s = fresh({ seats: [seats[0], { ...seats[1], bot: true }] });
  const first = units(s, 'p1', 'spear')[0], second = units(s, 'p2', 'spear')[0];
  first.x = 630; first.y = 400; second.x = 650; second.y = 400;
  const hp = second.hp; step(s); assert.ok(second.hp < hp);
  units(s, 'p2', 'hall')[0].hp = 0;
  step(s); assert.equal(s.phase, 'playing');
  step(s, 20);
  assert.ok(player(s, 'p2').lastQueuedSeq > 0, 'bot military still makes decisions without a hall');
  for (const entity of units(s, 'p2')) entity.hp = 0;
  step(s);
  assert.equal(s.phase, 'finished'); assert.equal(s.result.winnerTeam, 1); assert.equal(s.result.reason, 'elimination');
});

test('a paid training queue can preserve a team until its surviving army spawns', () => {
  const s = fresh(), worker = units(s, 'p1', 'worker')[0];
  send(s, { kind: 'build', workerId: worker.id, buildingKind: 'barracks', x: 320, y: 500 });
  step(s, 500);
  const barracks = units(s, 'p1', 'barracks')[0];
  assert.equal(barracks.complete, true);
  send(s, { kind: 'train', buildingId: barracks.id, unitKind: 'spear' }); step(s);
  for (const entity of units(s).filter((e) => e.id !== barracks.id)) entity.hp = 0;
  step(s); assert.equal(s.phase, 'playing');
  step(s, RULES.trainTicks.spear);
  assert.equal(units(s, 'p1', 'spear').length, 1); assert.equal(s.phase, 'playing');
});

test('fog excludes hidden enemies and hidden stock, and strips visible enemy private orders', () => {
  const s = fresh(), enemy = units(s, 'p2', 'spear')[0];
  const view = snapshotFor(s, 'p1');
  assert.equal(view.entities.some((e) => e.ownerId === 'p2'), false);
  assert.equal(view.deposits.find((d) => d.id === 'food-2').remaining, null);
  const serialized = JSON.stringify(view);
  s.deposits.find((d) => d.id === 'food-2').remaining = 1;
  player(s, 'p2').food = 999999;
  assert.equal(JSON.stringify(snapshotFor(s, 'p1')), serialized);
  enemy.x = 350; enemy.y = 400; enemy.order = { kind: 'move', x: 900, y: 20 };
  const visible = snapshotFor(s, 'p1').entities.find((e) => e.id === enemy.id);
  assert.ok(visible);
  assert.equal(Object.hasOwn(visible, 'order'), false);
  assert.equal(Object.hasOwn(visible, 'queue'), false);
  assert.equal(Object.hasOwn(visible, 'cargo'), false);
  assert.equal(Object.hasOwn(snapshotFor(s, 'p1').players[1], 'food'), false);
});

test('deterministic command replay and JSON checkpoint restore yield identical state', () => {
  const a = fresh({ seats: [seats[0], { ...seats[1], bot: true }] });
  const b = fresh({ seats: [seats[0], { ...seats[1], bot: true }] });
  for (const s of [a, b]) {
    const workers = units(s, 'p1', 'worker');
    send(s, { kind: 'gather', unitIds: [workers[0].id], depositId: 'food-1' });
    send(s, { kind: 'gather', unitIds: [workers[1].id], depositId: 'timber-1' });
    send(s, { kind: 'move', unitIds: [units(s, 'p1', 'spear')[0].id], x: 640, y: 176 });
  }
  step(a, 900);
  for (let i = 0; i < 90; i++) step(b, 10);
  assert.equal(canonicalState(a), canonicalState(b));
  const restored = JSON.parse(JSON.stringify(a));
  step(a, 900); step(restored, 900);
  assert.equal(canonicalState(a), canonicalState(restored));
});

test('a complete bot match terminates, and reset creates a clean repeatable world', () => {
  const options = { seed: 99, seats: seats.map((p) => ({ ...p, bot: true })) };
  const s = createMatch(options), initial = canonicalState(s);
  step(s, RULES.maxTicks);
  assert.equal(s.phase, 'finished'); assert.ok(s.result);
  assert.ok(s.tick <= RULES.maxTicks);
  for (const p of s.players) {
    assert.ok(p.food >= 0 && p.timber >= 0);
    assert.ok(snapshotFor(s, p.id).self.mobileCount <= RULES.mobileCap);
    assert.ok(snapshotFor(s, p.id).self.buildingCount <= RULES.buildingCap);
  }
  const stopped = canonicalState(s); step(s, 20); assert.equal(canonicalState(s), stopped);
  const reset = createMatch(options);
  assert.equal(reset.tick, 0); assert.equal(reset.phase, 'playing');
  assert.equal(canonicalState(reset), initial);
  assert.equal(reset.players.every((p) => p.commandResults.length === 0), true);
});

test('hard time limit records a draw and rejects further commands', () => {
  const s = fresh({ maxTicks: 10 });
  step(s, 100);
  assert.equal(s.tick, 10); assert.equal(s.result.winnerTeam, null); assert.equal(s.result.reason, 'draw');
  assert.equal(send(s, { kind: 'stop', unitIds: [units(s, 'p1', 'worker')[0].id] }).error, 'match_finished');
});
