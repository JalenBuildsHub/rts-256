// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/http.mjs';

test('portable app serves only declared game assets with correct MIME and CSP', async () => {
  const app = createApp();
  for (const [path, type] of [['/', 'text/html'], ['/app.mjs', 'text/javascript'], ['/network-coordinator.mjs', 'text/javascript'], ['/styles.css', 'text/css'], ['/shared/sim.mjs', 'text/javascript']]) {
    const result = await app(new Request(`http://test.local${path}`));
    assert.equal(result.status, 200);
    assert.ok(result.headers.get('content-type').startsWith(type));
    assert.match(result.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.ok((await result.text()).length > 100);
  }
  for (const path of ['/package.json', '/server/http.mjs', '/deploy/room.mjs', '/.env', '/missing']) assert.equal((await app(new Request(`http://test.local${path}`))).status, 404);
});

test('portable app provides distinct authenticated seats and no unauthenticated match view', async () => {
  const app = createApp();
  const call = (path, body, cookie) => app(new Request(`https://test.local${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', origin: 'https://test.local', ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  const created = await call('/api/create', { name: 'Host' });
  assert.equal(created.status, 200);
  const hostCookie = created.headers.get('set-cookie');
  assert.match(hostCookie, /HttpOnly/); assert.match(hostCookie, /Secure/); assert.match(hostCookie, /SameSite=Strict/);
  const host = await created.json();
  const code = host.code;
  const guestReply = await call('/api/join', { code, name: 'Guest' });
  const guest = await guestReply.json();
  assert.equal(guest.playerId, 'p2');
  assert.notEqual(hostCookie, guestReply.headers.get('set-cookie'));
  const unauthenticated = await call(`/api/state?code=${code}`);
  assert.equal(unauthenticated.status, 401);
  const resumed = await call(`/api/state?code=${code}`, null, hostCookie.split(';')[0]);
  const view = await resumed.json();
  assert.equal(view.playerId, 'p1');
  assert.equal(view.phase, 'playing');
  assert.equal(view.snapshot.players.length, 2);
  assert.ok(view.snapshot.entities.every(entity => entity.ownerId === 'p1'));
  assert.equal(view.snapshot.players.some(player => 'food' in player || 'token' in player), false);
});

test('API requests reject cross-origin mutations and unsupported routes', async () => {
  const app = createApp();
  const reply = await app(new Request('https://test.local/api/create', { method: 'POST', headers: { origin: 'https://hostile.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'No' }) }));
  assert.equal(reply.status, 403);
  const unknown = await app(new Request('https://test.local/api/global-state'));
  assert.equal(unknown.status, 404);
  const health = await (await app(new Request('https://test.local/health'))).json();
  assert.equal(health.seatsPerRoom, 2);
  assert.equal(health.maxRooms, 4);
});
