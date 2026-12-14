// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, LobbyController, RoomController, LIMITS, handleApi } from '../deploy/room.mjs';

const human = { participantKind: 'human', allowAgents: true };
const agent = { participantKind: 'agent', allowAgents: true };
const humanOnly = { participantKind: 'human', allowAgents: false };

function fixture() {
  let time = 1_000_000;
  let hook = null;
  const lobbyStore = new MemoryStore();
  const stores = Array.from({ length: LIMITS.rooms }, () => new MemoryStore());
  const rooms = stores.map((store) => new RoomController(store));
  let lobby = new LobbyController(lobbyStore);
  // Re-evaluate time when an RPC actually executes, matching the Worker adapter.
  const getRoom = (slot) => new Proxy({}, { get: (_, method) => (input) => {
    const invoke = () => rooms[slot][method]({ ...input, now: time });
    return hook ? hook({ slot, method, input, invoke }) : invoke();
  } });
  const call = (request) => handleApi(request, { lobby, getRoom, now: () => time });
  const client = (address) => {
    const cookies = new Map();
    return {
      async request(path, body, extraHeaders = {}) {
        const response = await call(new Request(`https://game.example${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            origin: 'https://game.example', 'cf-connecting-ip': address,
            cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extraHeaders,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  return {
    client, rooms, stores, lobbyStore, now: () => time,
    get lobby() { return lobby; },
    advance(ms) { time += ms; },
    hook(fn) { hook = fn; },
    restartLobby() { lobby = new LobbyController(lobbyStore); },
    registry() { return lobbyStore.get('registry'); },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('omitted policies fail closed while explicit human opt-in can join an agent-enabled invite', async () => {
  const f = fixture();
  const legacy = f.client('legacy');
  const created = await legacy.request('/api/create', { name: 'Legacy human' });
  assert.equal(created.body.allowAgents, false);
  assert.equal(created.body.visibility, 'private');
  assert.equal(created.body.participantKind, 'human');
  const rejected = await f.client('agent').request('/api/join', { code: created.body.code, name: 'AGENT', ...agent });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.error, 'agent_not_allowed');
  const enabled = await f.client('modern').request('/api/create', { name: 'Modern human', ...human });
  const visitor = f.client('visitor');
  const oldJoin = await visitor.request('/api/join', { code: enabled.body.code, name: 'Legacy visitor' });
  assert.equal(oldJoin.status, 409);
  assert.equal(oldJoin.body.error, 'agent_policy_mismatch');
  const optedIn = await visitor.request('/api/join', { code: enabled.body.code, name: 'Aware visitor', ...human });
  assert.equal(optedIn.body.phase, 'playing');
  assert.equal(optedIn.body.allowAgents, true);
});

test('agent declarations and policy fields are validated before consuming a room', async () => {
  const f = fixture(), one = f.client('invalid');
  for (const endpoint of ['/api/create', '/api/search']) {
    for (const policy of [false, undefined]) {
      const reply = await one.request(endpoint, { name: 'AGENT', participantKind: 'agent', ...(policy === undefined ? {} : { allowAgents: policy }) });
      assert.equal(reply.body.error, 'agent_not_allowed');
    }
    assert.equal((await one.request(endpoint, { name: 'Invalid', allowAgents: 'true' })).body.error, 'invalid_agent_policy');
    assert.equal((await one.request(endpoint, { name: 'Invalid', allowAgents: null })).body.error, 'invalid_agent_policy');
    assert.equal((await one.request(endpoint, { name: 'Invalid', participantKind: 'bot' })).body.error, 'invalid_participant_kind');
  }
  assert.equal((await one.request('/api/create', { name: 'Invalid', visibility: 'secret' })).body.error, 'invalid_visibility');
  assert.equal(f.registry(), undefined);
});

test('quick search never discovers private invites and only explicit public creation enters the queue', async () => {
  const f = fixture();
  const privateRoom = await f.client('private').request('/api/create', { name: 'Private host', ...human });
  const first = await f.client('search-one').request('/api/search', { name: 'AGENT one', ...agent });
  assert.equal(first.body.visibility, 'public');
  assert.equal(first.body.phase, 'waiting');
  assert.notEqual(first.body.code, privateRoom.body.code);
  const second = await f.client('search-two').request('/api/search', { name: 'Human two', ...human });
  assert.equal(second.body.code, first.body.code);
  assert.equal(second.body.phase, 'playing');
  const explicit = await f.client('explicit').request('/api/create', { name: 'Public host', ...humanOnly, visibility: 'public' });
  const next = await f.client('next').request('/api/search', { name: 'Human only', ...humanOnly });
  assert.equal(next.body.code, explicit.body.code);
  assert.equal(f.rooms[0].meta.seats.length, 1, 'the private host is never silently paired');
});

test('OFF searches never broaden; ON humans can enter an OFF room without changing its frozen policy', async () => {
  const f = fixture();
  const on = await f.client('on').request('/api/search', { name: 'Opted in', ...human });
  const off = await f.client('off').request('/api/search', { name: 'Humans only', ...humanOnly });
  assert.notEqual(off.body.code, on.body.code);
  assert.equal(off.body.allowAgents, false);
  const bot = await f.client('agent').request('/api/search', { name: 'AGENT', ...agent });
  assert.equal(bot.body.code, on.body.code);
  const compatible = await f.client('compatible').request('/api/search', { name: 'Flexible human', ...human });
  assert.equal(compatible.body.code, off.body.code);
  assert.equal(compatible.body.allowAgents, false);
  assert.deepEqual(compatible.body.snapshot.players.map((p) => p.participantKind), ['human', 'human']);
  const legacySearch = await f.client('legacy-search').request('/api/search', { name: 'Old client' });
  assert.equal(legacySearch.body.allowAgents, false);
});

test('session kind, room policy and saved seat preference cannot be changed by resume or search', async () => {
  const f = fixture(), owner = f.client('owner');
  const created = await owner.request('/api/search', { name: 'AGENT original', ...agent });
  const code = created.body.code;
  const changed = await owner.request('/api/join', { code, name: 'Human disguise', ...human });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, 'participant_kind_mismatch');
  const searched = await owner.request('/api/search', { name: 'Human disguise', ...human });
  assert.equal(searched.body.error, 'participant_kind_mismatch');
  const resumed = await owner.request('/api/search', { name: 'Ignored new name', ...agent });
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.code, code);
  assert.equal(resumed.body.playerId, 'p1');
  assert.equal(resumed.body.snapshot.players[0].name, 'AGENT original');
  assert.equal(resumed.body.participantKind, 'agent');
  assert.equal(f.registry().leases.length, 1);
  assert.equal(f.rooms[0].meta.seats.length, 1);
  const offOwner = f.client('off-owner');
  const off = await offOwner.request('/api/create', { name: 'Human', ...humanOnly });
  const effective = await offOwner.request('/api/join', { code: off.body.code, name: 'Human', ...human });
  assert.equal(effective.body.allowAgents, false);
  assert.equal(f.rooms[1].meta.seats[0].allowAgents, false, 'resume does not rewrite the original seat preference');
});

test('simultaneous searches cannot double-book a waiting seat or exceed four two-seat rooms', async () => {
  const f = fixture();
  const host = await f.client('host').request('/api/search', { name: 'Host', ...human });
  const replies = await Promise.all(Array.from({ length: 8 }, (_, index) => f.client(`parallel-${index}`).request('/api/search', { name: `AGENT ${index}`, ...agent })));
  assert.equal(replies.filter((reply) => reply.body.code === host.body.code && reply.body.playerId === 'p2').length, 1);
  assert.ok(f.registry().leases.length <= LIMITS.rooms);
  assert.ok(f.rooms.every((room) => (room.meta?.seats.length || 0) <= LIMITS.seats));
  for (const room of f.rooms) {
    if (!room.meta) continue;
    assert.equal(new Set(room.meta.seats.map((seat) => seat.token)).size, room.meta.seats.length);
  }
  for (const reply of replies.filter((r) => r.body.ok)) {
    assert.equal(Object.hasOwn(reply.body, 'claim'), false);
    assert.equal(Object.hasOwn(reply.body, 'token'), false);
    assert.equal(JSON.stringify(reply.body).includes('allocationId'), false);
  }
});

test('expired claims are replaceable, and old joins or cleanup cannot consume a replacement claim', async () => {
  const f = fixture();
  const hosted = await f.client('host').request('/api/search', { name: 'Host', ...human });
  const room = f.rooms[0];
  const old = f.lobby.search({ now: f.now(), clientKey: 'old', ...agent }).body;
  assert.equal(room.claimSeat({ code: old.code, claim: old.claim, now: f.now(), ...agent }).body.ok, true);
  f.advance(LIMITS.claimMs + 1);
  f.restartLobby();
  f.rooms[0] = new RoomController(f.stores[0]);
  const current = f.lobby.search({ now: f.now(), clientKey: 'current', ...agent }).body;
  assert.equal(current.code, hosted.body.code);
  assert.notEqual(current.claim.id, old.claim.id);
  assert.equal(f.rooms[0].claimSeat({ code: current.code, claim: current.claim, now: f.now(), ...agent }).body.ok, true);
  const stale = f.rooms[0].join({ code: old.code, claim: old.claim, token: null, newToken: 'a'.repeat(64), name: 'Old', now: f.now(), ...agent });
  assert.equal(stale.body.error, 'search_retry');
  f.rooms[0].cancelClaim({ code: old.code, claimId: old.claim.id });
  assert.equal(f.rooms[0].meta.joinClaim.id, current.claim.id);
  assert.equal(f.lobby.settle({ slot: old.slot, code: old.code, claimId: old.claim.id, now: f.now() }).ok, false);
  assert.equal(f.registry().leases[0].claim.id, current.claim.id);
  const joined = f.rooms[0].join({ code: current.code, claim: current.claim, token: null, newToken: 'b'.repeat(64), name: 'Current', now: f.now(), ...agent });
  assert.equal(joined.body.phase, 'playing');
  assert.equal(joined.body.snapshot.players[1].name, 'Current');
});

test('a delayed search RPC cannot join after its claim expires and a new search takes the seat', async () => {
  const f = fixture();
  const hosted = await f.client('host').request('/api/search', { name: 'Host', ...human });
  const paused = deferred(), proceed = deferred();
  let held = false;
  f.hook(({ method, input, invoke }) => {
    if (method === 'join' && input.claim && !held) {
      held = true; paused.resolve();
      return proceed.promise.then(invoke);
    }
    return invoke();
  });
  const staleClient = f.client('stale');
  const oldRequest = staleClient.request('/api/search', { name: 'AGENT slow', ...agent });
  await paused.promise;
  f.advance(LIMITS.claimMs + 1);
  const winner = await f.client('winner').request('/api/search', { name: 'AGENT current', ...agent });
  assert.equal(winner.body.code, hosted.body.code);
  assert.equal(winner.body.phase, 'playing');
  proceed.resolve();
  const old = await oldRequest;
  assert.equal(old.status, 409);
  assert.equal(old.headers.get('set-cookie'), null);
  assert.equal(f.rooms[0].meta.seats[1].name, 'AGENT current');
  assert.equal((await staleClient.request(`/api/state?code=${hosted.body.code}`)).status, 401);
});

test('expired room allocations cannot overwrite or release a newly assigned slot', () => {
  const f = fixture();
  const old = f.lobby.reserve({ now: f.now(), clientKey: 'old', ...human, visibility: 'public' }).body;
  assert.equal(f.rooms[0].initialize({ ...old, now: f.now(), name: 'Old', token: 'a'.repeat(64), ...human }).body.ok, true);
  f.advance(LIMITS.claimMs + 1);
  const next = f.lobby.reserve({ now: f.now(), clientKey: 'next', ...human, visibility: 'public' }).body;
  assert.equal(next.slot, old.slot);
  assert.equal(f.rooms[0].initialize({ ...next, now: f.now(), name: 'New', token: 'b'.repeat(64), ...human }).body.ok, true);
  assert.equal(f.lobby.publish({ slot: next.slot, code: next.code, claimId: next.claim.id, now: f.now() }).ok, true);
  assert.equal(f.rooms[0].confirmAllocation({ code: next.code, claimId: next.claim.id, now: f.now() }).body.ok, true);
  assert.equal(f.rooms[0].initialize({ ...old, now: f.now(), name: 'Old late', token: 'a'.repeat(64), ...human }).body.error, 'search_retry');
  assert.equal(f.rooms[0].confirmAllocation({ code: old.code, claimId: old.claim.id, now: f.now() }).body.ok, false);
  f.rooms[0].abortAllocation({ code: old.code, claimId: old.claim.id });
  f.lobby.release({ slot: old.slot, code: old.code });
  assert.equal(f.rooms[0].meta.code, next.code);
  assert.equal(f.rooms[0].meta.phase, 'waiting');
  assert.equal(f.registry().leases[0].code, next.code);
});

test('direct invite joins cannot consume an active public-search claim', async () => {
  const f = fixture();
  const host = await f.client('host').request('/api/search', { name: 'Host', ...human });
  const claim = f.lobby.search({ now: f.now(), clientKey: 'searcher', ...agent }).body;
  f.rooms[0].claimSeat({ code: claim.code, claim: claim.claim, now: f.now(), ...agent });
  const visitor = f.client('visitor');
  const refused = await visitor.request('/api/join', { code: host.body.code, name: 'Visitor', ...human });
  assert.equal(refused.body.error, 'search_retry');
  f.advance(LIMITS.claimMs + 1);
  assert.equal((await visitor.request('/api/join', { code: host.body.code, name: 'Visitor', ...human })).body.phase, 'playing');
});

test('agent labels and policy survive waiting restart; playing restart aborts without replacement or takeover', async () => {
  const f = fixture(), owner = f.client('owner');
  const created = await owner.request('/api/search', { name: 'AGENT owner', ...agent });
  f.rooms[0] = new RoomController(f.stores[0]);
  f.restartLobby();
  const resumed = await owner.request('/api/join', { code: created.body.code, name: 'Ignored', ...agent });
  assert.equal(resumed.body.phase, 'waiting');
  assert.equal(resumed.body.allowAgents, true);
  assert.equal(resumed.body.visibility, 'public');
  assert.equal(resumed.body.snapshot.players[0].participantKind, 'agent');
  await f.client('human').request('/api/search', { name: 'Human', ...human });
  f.rooms[0] = new RoomController(f.stores[0]);
  const restarted = await owner.request(`/api/state?code=${created.body.code}`);
  assert.equal(restarted.body.phase, 'aborted');
  assert.equal(restarted.body.terminalReason, 'server_restart');
  assert.equal(restarted.body.snapshot, null);
  assert.equal(restarted.body.participantKind, 'agent');
  assert.equal(f.registry().leases.length, 0);
});

test('persisted legacy rooms and registry entries default to private human-only policy', async () => {
  const f = fixture(), host = f.client('legacy');
  const created = await host.request('/api/create', { name: 'Legacy host' });
  const saved = f.stores[0].get('room');
  delete saved.allowAgents;
  delete saved.visibility;
  delete saved.seats[0].participantKind;
  delete saved.seats[0].allowAgents;
  f.stores[0].set('room', saved);
  const registry = f.registry();
  delete registry.leases[0].allowAgents;
  delete registry.leases[0].visibility;
  delete registry.leases[0].phase;
  f.lobbyStore.set('registry', registry);
  f.rooms[0] = new RoomController(f.stores[0]);
  f.restartLobby();
  const view = await host.request(`/api/state?code=${created.body.code}`);
  assert.equal(view.body.allowAgents, false);
  assert.equal(view.body.visibility, 'private');
  assert.equal(view.body.participantKind, 'human');
  assert.equal((await f.client('agent').request('/api/join', { code: created.body.code, name: 'AGENT', ...agent })).body.error, 'agent_not_allowed');
  const queued = await f.client('search').request('/api/search', { name: 'Human', ...humanOnly });
  assert.notEqual(queued.body.code, created.body.code);
});

test('remote agents receive the same filtered state, ownership checks and idempotent paid commands', async () => {
  const f = fixture(), one = f.client('one'), two = f.client('two');
  const created = await one.request('/api/search', { name: 'AGENT one', ...agent, bot: true });
  const joined = await two.request('/api/search', { name: 'AGENT two', ...agent, bot: true });
  const { code } = created.body;
  assert.equal(joined.body.code, code);
  assert.deepEqual(joined.body.snapshot.players.map((p) => [p.participantKind, p.bot]), [['agent', false], ['agent', false]]);
  const first = (await one.request(`/api/state?code=${code}`)).body.snapshot;
  const enemyHall = joined.body.snapshot.entities.find((e) => e.kind === 'hall').id;
  assert.equal(first.entities.some((e) => e.id === enemyHall), false);
  assert.equal(first.deposits.find((d) => d.id === 'food-2').remaining, null);
  assert.equal(Object.hasOwn(first.players[1], 'food'), false);
  const forged = await one.request('/api/command', { code, protocol: 1, epoch: 1, seq: 1, playerId: 'p2', command: { kind: 'train', buildingId: enemyHall, unitKind: 'worker' } });
  assert.equal(forged.body.error, 'not_your_building');
  const hall = first.entities.find((e) => e.kind === 'hall').id;
  const command = { code, protocol: 1, epoch: 1, seq: 1, command: { kind: 'train', buildingId: hall, unitKind: 'worker' } };
  assert.equal((await one.request('/api/command', command)).body.accepted, true);
  assert.equal((await one.request('/api/command', command)).body.accepted, true);
  f.advance(50);
  const after = (await one.request(`/api/state?code=${code}`)).body.snapshot;
  assert.equal(after.self.food, 90);
  assert.equal(after.self.lastAppliedSeq, 1);
  assert.equal(after.entities.find((e) => e.id === hall).queue.length, 1);
  assert.equal(f.rooms[0].sim.players[1].lastQueuedSeq, 0, 'remote participation never starts the built-in bot');
});

test('search retains origin checks, bounded rates, cooldowns and cancellation cleanup', async () => {
  const f = fixture(), one = f.client('one');
  assert.equal((await one.request('/api/search', { name: 'Human', ...human }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await one.request('/api/search')).status, 405);
  const first = await one.request('/api/search', { name: 'Human', ...human });
  for (let count = 0; count < LIMITS.searchBurst - 1; count++) assert.equal((await one.request('/api/search', { name: 'Human', ...human })).body.resumed, true);
  const limited = await one.request('/api/search', { name: 'Human', ...human });
  assert.equal(limited.body.error, 'search_rate_limited');
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.equal((await one.request('/api/leave', { code: first.body.code })).body.phase, 'ended');
  assert.equal(f.registry().leases.length, 0);
  f.advance(1000);
  assert.equal((await one.request('/api/search', { name: 'Again', ...human })).body.error, 'create_rate_limited');
  assert.equal((await f.client('replacement').request('/api/search', { name: 'Next', ...human })).body.phase, 'waiting');
});

test('room exhaustion and expired waiting rooms preserve policy and slot bounds', async () => {
  const f = fixture();
  for (let index = 0; index < LIMITS.rooms; index++) await f.client(`private-${index}`).request('/api/create', { name: `Private ${index}`, ...human });
  const fifth = f.client('fifth');
  const full = await fifth.request('/api/search', { name: 'Human only', ...humanOnly });
  assert.equal(full.body.error, 'rooms_full');
  assert.equal(f.rooms.every((room) => room.meta.visibility === 'private' && room.meta.seats.length === 1), true);
  f.advance(LIMITS.waitingMs);
  const after = await fifth.request('/api/search', { name: 'Human only', ...humanOnly });
  assert.equal(after.status, 200);
  assert.equal(after.body.allowAgents, false);
  assert.equal(after.body.visibility, 'public');
  assert.equal(f.registry().leases.length, 1);
});

test('persistent unauthenticated search-rate records have a fixed maximum', () => {
  const f = fixture();
  for (let index = 0; index < 150; index++) f.lobby.search({ now: f.now(), clientKey: `key-${index}`, ...human });
  assert.equal(f.registry().searches.length, 128);
  assert.ok(f.registry().leases.length <= LIMITS.rooms);
});

test('a lost search join reply ends only its admitted seat and releases the ended room', async () => {
  const f = fixture(), host = f.client('host'), visitor = f.client('visitor');
  const waiting = await host.request('/api/search', { name: 'Host', ...human });
  let lost = false;
  f.hook(({ method, input, invoke }) => {
    const result = invoke();
    if (method === 'join' && input.claim && !lost) { lost = true; throw new Error('lost join reply'); }
    return result;
  });
  await assert.rejects(() => visitor.request('/api/search', { name: 'AGENT visitor', ...agent }), /lost join reply/);
  const observed = await host.request(`/api/state?code=${waiting.body.code}`);
  assert.equal(observed.body.phase, 'aborted');
  assert.equal(observed.body.terminalReason, 'admission_failed');
  assert.equal(f.registry().leases.length, 0);
  assert.equal((await visitor.request(`/api/state?code=${waiting.body.code}`)).status, 401);
});

test('known successful search and invite joins retain their cookies when registry marking fails', async () => {
  for (const mode of ['search', 'join']) {
    const f = fixture(), host = f.client(`host-${mode}`), visitor = f.client(`visitor-${mode}`);
    const waiting = await host.request(mode === 'search' ? '/api/search' : '/api/create', { name: 'Host', ...human });
    const mark = f.lobby.markPlaying.bind(f.lobby);
    f.lobby.markPlaying = () => { throw new Error('registry temporarily unavailable'); };
    const joined = await visitor.request(`/api/${mode}`, { name: 'AGENT visitor', ...agent, ...(mode === 'join' ? { code: waiting.body.code } : {}) });
    assert.equal(joined.status, 200);
    assert.equal(joined.body.phase, 'playing');
    assert.ok(joined.headers.get('set-cookie'));
    assert.equal((await visitor.request(`/api/state?code=${waiting.body.code}`)).body.playerId, 'p2');
    assert.equal(f.registry().leases.length, 1);
    // Simulate the cached waiting deadline expiring while that room is already
    // playing. Admission must inspect the room, not drop its active lease.
    f.advance(LIMITS.waitingMs);
    const next = await f.client(`next-${mode}`).request('/api/search', { name: 'Next player', ...human });
    assert.equal(next.body.phase, 'waiting');
    assert.notEqual(next.body.code[0], waiting.body.code[0]);
    assert.equal(f.registry().leases.some((entry) => entry.code === waiting.body.code), true);
    assert.equal(f.rooms[0].meta.phase, 'playing');
    f.lobby.markPlaying = mark;
    await f.client(`repair-${mode}`).request('/api/search', { name: 'Other player', ...human });
    assert.equal(f.registry().leases.find((entry) => entry.code === waiting.body.code).phase, 'playing');
  }
});

test('a lost direct invite join reply cleans up the token that was admitted', async () => {
  const f = fixture(), host = f.client('host');
  const created = await host.request('/api/create', { name: 'Host', ...human });
  let lost = false;
  f.hook(({ method, input, invoke }) => {
    const result = invoke();
    if (method === 'join' && !input.claim && !lost) { lost = true; throw new Error('lost invite reply'); }
    return result;
  });
  await assert.rejects(() => f.client('guest').request('/api/join', { code: created.body.code, name: 'AGENT', ...agent }), /lost invite reply/);
  assert.equal(f.rooms[0].meta.phase, 'aborted');
  assert.equal(f.rooms[0].meta.terminalReason, 'admission_failed');
  assert.equal(f.registry().leases.length, 0);
});

test('cancelling an uncertain invite fences a commit that arrives after cleanup and restart', async () => {
  const f = fixture(), host = f.client('host');
  const created = await host.request('/api/create', { name: 'Host', ...human });
  let delayed;
  f.hook(({ method, invoke }) => {
    if (method === 'join' && !delayed) { delayed = invoke; throw new Error('invite delivery uncertain'); }
    return invoke();
  });
  await assert.rejects(() => f.client('guest').request('/api/join', { code: created.body.code, name: 'AGENT', ...agent }), /invite delivery uncertain/);
  assert.equal(f.rooms[0].meta.phase, 'waiting');
  assert.equal(f.rooms[0].meta.seats.length, 1);
  assert.equal(f.registry().leases.length, 1);
  f.rooms[0] = new RoomController(f.stores[0]);
  const late = delayed();
  assert.equal(late.body.error, 'search_retry');
  assert.equal(f.rooms[0].meta.seats.length, 1);
  const next = await f.client('new-guest').request('/api/join', { code: created.body.code, name: 'New AGENT', ...agent });
  assert.equal(next.body.phase, 'playing');
  assert.equal(next.body.snapshot.players[1].name, 'New AGENT');
});

test('lost creator confirmation after a concurrent opponent joins ends that exact allocation', async () => {
  const f = fixture(), host = f.client('host'), peer = f.client('peer');
  let joined, lost = false;
  f.hook(async ({ method, invoke }) => {
    const result = invoke();
    if (method === 'confirmAllocation' && !lost) {
      lost = true;
      joined = await peer.request('/api/search', { name: 'AGENT peer', ...agent });
      assert.equal(joined.body.phase, 'playing');
      throw new Error('lost creator confirmation');
    }
    return result;
  });
  await assert.rejects(() => host.request('/api/search', { name: 'Host', ...human }), /lost creator confirmation/);
  assert.equal(f.rooms[0].meta.seats.length, 2);
  assert.equal(f.rooms[0].meta.phase, 'aborted');
  assert.equal(f.registry().leases.length, 0);
  const peerView = await peer.request(`/api/state?code=${joined.body.code}`);
  assert.equal(peerView.body.phase, 'aborted');
  assert.equal(peerView.body.terminalReason, 'admission_failed');
});

test('cancellation before an uncertain initialize arrives blocks late allocation without affecting a replacement', async () => {
  const f = fixture();
  let delayed;
  f.hook(({ method, invoke }) => {
    if (method === 'initialize' && !delayed) { delayed = invoke; throw new Error('initialization delivery uncertain'); }
    return invoke();
  });
  await assert.rejects(() => f.client('old').request('/api/create', { name: 'Old host', ...human }), /initialization delivery uncertain/);
  assert.equal(f.registry().leases.length, 0);
  f.rooms[0] = new RoomController(f.stores[0]);
  assert.equal(delayed().body.error, 'search_retry');
  assert.equal(f.rooms[0].meta, null);
  const replacement = await f.client('new').request('/api/create', { name: 'New host', ...human });
  assert.equal(replacement.body.phase, 'waiting');
  assert.equal(delayed().body.error, 'search_retry');
  assert.equal(f.rooms[0].meta.code, replacement.body.code);
});

test('cleanup for a lost join cannot end or release a newer room in the same slot', async () => {
  const f = fixture(), host = f.client('host'), replacementHost = f.client('replacement');
  const created = await host.request('/api/create', { name: 'Original host', ...human });
  let replacement, lost = false;
  f.hook(async ({ method, invoke }) => {
    const result = invoke();
    if (method === 'join' && !lost) {
      lost = true;
      await host.request('/api/leave', { code: created.body.code });
      replacement = await replacementHost.request('/api/create', { name: 'Replacement', ...human });
      throw new Error('old join reply lost after replacement');
    }
    return result;
  });
  await assert.rejects(() => f.client('guest').request('/api/join', { code: created.body.code, name: 'AGENT guest', ...agent }), /old join reply lost/);
  assert.equal(replacement.body.phase, 'waiting');
  assert.equal(f.rooms[0].meta.code, replacement.body.code);
  assert.equal(f.rooms[0].meta.phase, 'waiting');
  assert.equal(f.registry().leases[0].code, replacement.body.code);
  assert.equal((await replacementHost.request(`/api/state?code=${replacement.body.code}`)).body.playerId, 'p1');
});

test('cancellation fences are bounded and fail closed until their short deadlines', async () => {
  const f = fixture();
  const created = await f.client('host').request('/api/create', { name: 'Host', ...human });
  const expiresAt = f.now() + LIMITS.claimMs;
  for (let index = 1; index <= LIMITS.cancellationRecords + 5; index++) {
    f.rooms[0].cancelAdmission({ slot: 0, code: created.body.code, token: index.toString(16).padStart(64, '0'), expiresAt, now: f.now() });
  }
  const fences = f.stores[0].get('admission_fences');
  assert.equal(fences.cancelled.length, LIMITS.cancellationRecords);
  assert.equal(fences.blockedUntil, expiresAt);
  const blocked = await f.client('guest').request('/api/join', { code: created.body.code, name: 'AGENT', ...agent });
  assert.equal(blocked.body.error, 'search_retry');
  f.advance(LIMITS.claimMs + 1);
  const admitted = await f.client('next-guest').request('/api/join', { code: created.body.code, name: 'AGENT next', ...agent });
  assert.equal(admitted.body.phase, 'playing');
  assert.equal(f.stores[0].get('admission_fences').cancelled.length, 0);
});
