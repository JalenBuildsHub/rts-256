// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, LobbyController, RoomController, LIMITS, handleApi } from '../deploy/room.mjs';

function fixture() {
  let time = 1_000_000;
  const lobbyStore = new MemoryStore();
  const stores = Array.from({ length: 4 }, () => new MemoryStore());
  const rooms = stores.map((store) => new RoomController(store));
  const lobby = new LobbyController(lobbyStore);
  const call = (request) => handleApi(request, { lobby, getRoom: (slot) => rooms[slot], now: () => time });
  const client = (address) => {
    const cookies = new Map();
    return {
      async request(path, body, options = {}) {
        const headers = {
          origin: 'https://game.example', 'cf-connecting-ip': address,
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...options.headers,
        };
        const response = await call(new Request(`https://game.example${path}`, {
          method: body === undefined ? 'GET' : 'POST', headers,
          ...(body === undefined ? {} : { body: options.rawBody ?? JSON.stringify(body) }),
        }));
        const cookie = response.headers.get('set-cookie');
        if (cookie) {
          const [name, value] = cookie.split(';')[0].split('=');
          if (value) cookies.set(name, value); else cookies.delete(name);
        }
        return { status: response.status, headers: response.headers, body: await response.json() };
      },
    };
  };
  return { call, client, rooms, stores, lobby, advance: (ms) => { time += ms; } };
}

async function playing(f) {
  const one = f.client('192.0.2.1'), two = f.client('192.0.2.2');
  const created = await one.request('/api/create', { name: 'First player' });
  const code = created.body.code;
  const joined = await two.request('/api/join', { code, name: 'Second player' });
  assert.equal(created.status, 200);
  assert.equal(joined.status, 200);
  return { one, two, code, created, joined };
}

test('room cookies resume their owner; separate profiles claim at most two seats', async () => {
  const f = fixture(), one = f.client('192.0.2.1');
  const created = await one.request('/api/create', { name: 'First player' });
  assert.equal(created.body.phase, 'waiting');
  assert.equal(created.body.occupiedSeats, 1);
  assert.equal(created.body.playerId, 'p1');
  assert.equal(created.body.snapshot.tick, 0);
  assert.equal(created.body.allowAgents, false, 'legacy clients without the toggle remain human-only');
  assert.equal(created.body.visibility, 'private');
  assert.equal(created.body.participantKind, 'human');
  assert.match(created.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.match(created.headers.get('set-cookie'), /; Secure/);
  assert.equal('token' in created.body, false);
  const { code } = created.body;
  const resumed = await one.request('/api/join', { code, name: 'Different supplied name' });
  assert.equal(resumed.body.playerId, 'p1');
  assert.equal(resumed.body.phase, 'waiting');
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.headers.get('set-cookie'), null);
  assert.equal(resumed.body.snapshot.players[0].name, 'First player');
  const two = f.client('192.0.2.2');
  const joined = await two.request('/api/join', { code: code.toLowerCase(), name: 'Second player' });
  assert.equal(joined.body.playerId, 'p2');
  assert.equal(joined.body.phase, 'playing');
  assert.equal(joined.body.occupiedSeats, 2);
  const third = await f.client('192.0.2.3').request('/api/join', { code, name: 'Third player' });
  assert.equal(third.status, 409);
  assert.equal(third.body.error, 'room_full');
  assert.equal((await one.request(`/api/state?code=${code}`)).body.playerId, 'p1');
  assert.equal((await two.request(`/api/state?code=${code}`)).body.playerId, 'p2');
});

test('sessions and server-side ownership protect commands and filtered snapshots', async () => {
  const f = fixture(), { one, two, code, joined } = await playing(f);
  const stranger = f.client('192.0.2.99');
  assert.equal((await stranger.request(`/api/state?code=${code}`)).status, 401);
  const opponentHall = joined.body.snapshot.entities.find((entity) => entity.kind === 'hall').id;
  const rejected = await one.request('/api/command', {
    code, protocol: 1, epoch: 1, seq: 1, playerId: 'p2',
    command: { kind: 'train', buildingId: opponentHall, unitKind: 'worker' },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, 'not_your_building');
  const ownState = (await one.request(`/api/state?code=${code}`)).body.snapshot;
  assert.equal(ownState.entities.some((entity) => entity.id === opponentHall), false);
  assert.equal((await two.request(`/api/state?code=${code}`)).body.snapshot.self.food, 120);
});

test('duplicate commands are idempotent and conflicting sequence reuse is rejected', async () => {
  const f = fixture(), { one, code, created } = await playing(f);
  const hall = created.body.snapshot.entities.find((entity) => entity.kind === 'hall').id;
  const envelope = { code, protocol: 1, epoch: 1, seq: 1, command: { kind: 'train', buildingId: hall, unitKind: 'worker' } };
  assert.equal((await one.request('/api/command', envelope)).body.accepted, true);
  assert.equal((await one.request('/api/command', envelope)).body.accepted, true);
  f.advance(50);
  const snapshot = (await one.request(`/api/state?code=${code}`)).body.snapshot;
  assert.equal(snapshot.self.lastAppliedSeq, 1);
  assert.equal(snapshot.self.food, 90, 'a repeated command may charge resources only once');
  assert.equal(snapshot.entities.find((entity) => entity.id === hall).queue.length, 1);
  const conflict = await one.request('/api/command', { ...envelope, command: { kind: 'stop', unitIds: ['e2'] } });
  assert.equal(conflict.status, 400);
  assert.equal(conflict.body.error, 'stale_or_conflicting_sequence');
});

test('origin, body-size, method, schema and request-rate limits reject invalid requests', async () => {
  const f = fixture(), one = f.client('192.0.2.1');
  assert.equal((await one.request('/api/create', { name: 'Valid' }, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await one.request('/api/create', { name: 'Valid' }, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await one.request('/api/create', { name: 'x'.repeat(5000) })).status, 413);
  assert.equal((await one.request('/api/create', {}, { rawBody: '{' })).status, 400);
  assert.equal((await one.request('/api/create', { name: '<script>' })).status, 400);
  assert.equal((await one.request('/api/create')).status, 405);
  const created = await one.request('/api/create', { name: 'Valid' });
  const { code } = created.body;
  const replies = [];
  for (let index = 0; index < 13; index++) replies.push(await one.request(`/api/state?code=${code}`));
  assert.equal(replies.at(-1).status, 429);
  assert.equal(replies.at(-1).headers.get('retry-after'), '1');
  f.advance(1000);
  assert.equal((await one.request(`/api/state?code=${code}`)).status, 200);
});

test('wrong codes and unauthenticated leave cannot expose or release rooms', async () => {
  const f = fixture(), { one, code } = await playing(f);
  const wrongCode = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A');
  const stranger = f.client('192.0.2.99');
  assert.equal((await one.request(`/api/state?code=${wrongCode}`)).status, 404);
  assert.equal((await one.request('/api/state?code=../../other')).status, 400);
  assert.equal((await stranger.request('/api/leave', { code })).status, 401);
  assert.equal((await one.request(`/api/state?code=${code}`)).body.phase, 'playing');
  assert.equal((await one.request('/api/unknown')).status, 404);
});

test('four-slot admission, create cooldown, release guards and lease expiry are bounded', async () => {
  const f = fixture();
  const clients = Array.from({ length: 6 }, (_, index) => f.client(`192.0.2.${index + 1}`));
  const created = [];
  for (let index = 0; index < 4; index++) created.push(await clients[index].request('/api/create', { name: `Player ${index + 1}` }));
  assert.deepEqual(created.map((response) => response.body.code[0]), ['A', 'B', 'C', 'D']);
  assert.equal((await clients[4].request('/api/create', { name: 'Fifth player' })).body.error, 'rooms_full');
  const firstCode = created[0].body.code;
  assert.equal((await clients[0].request('/api/leave', { code: firstCode })).body.phase, 'ended');
  assert.equal((await clients[0].request('/api/create', { name: 'Same source' })).body.error, 'create_rate_limited');
  const reused = await clients[4].request('/api/create', { name: 'Replacement player' });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.code[0], 'A');
  assert.notEqual(reused.body.code, firstCode);
  f.lobby.release({ slot: 0, code: firstCode });
  assert.equal((await clients[5].request('/api/create', { name: 'Sixth player' })).body.error, 'rooms_full', 'a stale lease cannot release a replacement');
  f.advance(LIMITS.leaseMs + 1);
  assert.equal((await clients[5].request('/api/create', { name: 'After expiry' })).status, 200);
});

test('waiting expiry releases a slot and a long request gap aborts rather than skipping ticks', async () => {
  const f = fixture(), one = f.client('192.0.2.1');
  const created = await one.request('/api/create', { name: 'Waiting player' });
  f.advance(LIMITS.waitingMs);
  const expired = await one.request(`/api/state?code=${created.body.code}`);
  assert.equal(expired.status, 200);
  assert.equal(expired.body.phase, 'ended');
  assert.equal(expired.body.terminalReason, 'waiting_timeout');
  assert.equal(expired.body.occupiedSeats, 1);
  const next = await playing(f);
  f.advance(2500);
  const catchup = await next.one.request(`/api/state?code=${next.code}`);
  assert.equal(catchup.body.snapshot.tick, 40, 'catch-up is bounded to forty full ticks per request');
  f.advance(50);
  const retainedDebt = await next.two.request(`/api/state?code=${next.code}`);
  assert.equal(retainedDebt.body.snapshot.tick, 51, 'unprocessed time debt is retained');
  f.advance(LIMITS.maxRequestGapMs + 1);
  const aborted = await next.one.request(`/api/state?code=${next.code}`);
  assert.equal(aborted.status, 200);
  assert.equal(aborted.body.phase, 'aborted');
  assert.equal(aborted.body.terminalReason, 'request_gap');
  assert.equal(aborted.body.snapshot.tick, 51);
});

test('restart restores waiting ownership but honestly aborts an in-progress match', async () => {
  const f = fixture(), one = f.client('192.0.2.1');
  const created = await one.request('/api/create', { name: 'Persistent owner' });
  const { code } = created.body;
  f.rooms[0] = new RoomController(f.stores[0]);
  assert.equal((await one.request(`/api/state?code=${code}`)).body.phase, 'waiting');
  await f.client('192.0.2.2').request('/api/join', { code, name: 'Second player' });
  f.advance(200);
  assert.equal((await one.request(`/api/state?code=${code}`)).body.snapshot.tick, 4);
  f.rooms[0] = new RoomController(f.stores[0]);
  const restarted = await one.request(`/api/state?code=${code}`);
  assert.equal(restarted.status, 200);
  assert.equal(restarted.body.phase, 'aborted');
  assert.equal(restarted.body.terminalReason, 'server_restart');
  assert.equal(restarted.body.snapshot, null);
});
