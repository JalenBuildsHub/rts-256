// SPDX-License-Identifier: Apache-2.0
// One bounded, automated two-session scoring scenario. No human-capacity claim.
// Run only against a deployment you operate or have permission to test.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const base = process.env.RTS_BASE_URL;
if (!base) throw new Error('Set RTS_BASE_URL to an authorized test deployment.');
const origin = new URL(base).origin;
const seats = [{ name: 'AutomatedQA scoring', cookie: '', seq: 0 }, { name: 'AutomatedQA observer', cookie: '', seq: 0 }];
let code, requests = 0, outcome;
async function call(seat, path, body) {
  if (++requests > 400) throw new Error('Bounded test request budget exhausted');
  const response = await fetch(origin + path, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(8000),
    headers: { origin, 'content-type': 'application/json', ...(seat.cookie ? { cookie: seat.cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const cookie = response.headers.get('set-cookie');
  if (cookie) seat.cookie = cookie.split(';')[0];
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(`API ${response.status}: ${data.error || 'unknown'}`);
  return data;
}
const command = (value) => call(seats[0], '/api/command', { code, protocol: 1, epoch: 1, seq: ++seats[0].seq, command: value });
const began = Date.now();
try {
  const created = await call(seats[0], '/api/create', { name: seats[0].name });
  code = created.code;
  await call(seats[1], '/api/join', { code, name: seats[1].name });
  let room = await call(seats[0], `/api/state?code=${code}`);
  const own = room.snapshot.entities;
  const army = own.find(e => e.kind === 'spear');
  const worker = own.filter(e => e.kind === 'worker').sort((a, b) => b.y - a.y)[0];
  await command({ kind: 'move', unitIds: [army.id], x: 640, y: 176 });
  await command({ kind: 'build', workerId: worker.id, buildingKind: 'barracks', x: 380, y: 500 });
  let trained = false;
  const assigned = new Set([army.id]);
  let lastReported = -1;
  let previousTick = 0;
  while (Date.now() - began < 190_000) {
    await delay(1100);
    room = await call(seats[0], `/api/state?code=${code}`);
    const peer = await call(seats[1], `/api/state?code=${code}`);
    assert.ok(room.snapshot.tick >= previousTick);
    previousTick = room.snapshot.tick;
    if (room.snapshot.phase === 'finished') {
      assert.equal(peer.snapshot.phase, 'finished');
      assert.deepEqual(room.snapshot.result, peer.snapshot.result);
      assert.equal(room.snapshot.result.winnerTeam, 1);
      assert.equal(room.snapshot.result.reason, 'score');
      outcome = { passed: true, scenario: 'automated_three_site_score_victory', automatedGuestSessions: 2, humanParticipants: 0, sameMatchSeats: 2, finalTick: room.snapshot.tick, simulatedSeconds: room.snapshot.tick / 20, result: room.snapshot.result, scores: room.snapshot.players.map(p => ({ team: p.team, score: p.score })), elapsedSeconds: Number(((Date.now() - began) / 1000).toFixed(2)) };
      break;
    }
    assert.equal(room.phase, 'playing', `Unexpected room phase: ${room.terminalReason || room.phase}`);
    const barracks = room.snapshot.entities.find(e => e.ownerId === 'p1' && e.kind === 'barracks' && e.complete);
    if (barracks && !trained) {
      await command({ kind: 'train', buildingId: barracks.id, unitKind: 'spear' });
      await command({ kind: 'train', buildingId: barracks.id, unitKind: 'spear' });
      trained = true;
    }
    for (const unit of room.snapshot.entities.filter(e => e.ownerId === 'p1' && e.kind === 'spear' && !assigned.has(e.id))) {
      const y = assigned.size === 1 ? 400 : 624;
      await command({ kind: 'move', unitIds: [unit.id], x: 640, y });
      assigned.add(unit.id);
    }
    const elapsedWindow = Math.floor((Date.now() - began) / 30_000);
    if (elapsedWindow > lastReported) {
      lastReported = elapsedWindow;
      console.error(`Scoring scenario: tick ${room.snapshot.tick}, score ${room.snapshot.players[0].score}, requests ${requests}`);
    }
  }
  assert.ok(outcome, 'The bounded scoring scenario did not finish within190seconds');
} finally {
  if (code) for (const seat of seats) {
    if (!seat.cookie) continue;
    try { await call(seat, '/api/leave', { code }); } catch (error) { console.error('Cleanup response:', error.message); }
  }
}
console.log(JSON.stringify({ ...outcome, requests, deployment: origin, limitations: ['Automated clients, not human playtesters', 'Cooperative scoring scenario without contested combat', 'Two-seat result only', 'No production performance or large-match claim'] }, null, 2));
