// SPDX-License-Identifier: Apache-2.0
// Real sockets and independent cookie jars. Run in an environment allowing bind.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from '../server/http.mjs';
const server = createServer();
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, cookie) => fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const assetPaths = [
    ['/', 'text/html'], ['/index.html', 'text/html'], ['/styles.css', 'text/css'],
    ['/app.mjs', 'text/javascript'], ['/network-coordinator.mjs', 'text/javascript'],
    ['/shared/sim.mjs', 'text/javascript'],
    ['/agent-play.json', 'application/json'],
  ];
  for (const [path, type] of assetPaths) {
    const asset = await call(path);
    assert.equal(asset.status, 200, path);
    assert.ok(asset.headers.get('content-type')?.startsWith(type), `${path} content type`);
    assert.ok((await asset.text()).length > 100, `${path} nonempty content`);
  }
  const a = await call('/api/create', { name: 'HTTP test host' });
  const aCookie = a.headers.get('set-cookie').split(';')[0];
  const { code } = await a.json();
  const b = await call('/api/join', { code, name: 'HTTP test guest' });
  const bCookie = b.headers.get('set-cookie').split(';')[0];
  const guest = await b.json();
  assert.equal(guest.playerId, 'p2');
  const host = await (await call(`/api/state?code=${code}`, null, aCookie)).json();
  const own = host.snapshot.entities.find(e => e.kind === 'worker');
  const command = await (await call('/api/command', { code, protocol: 1, epoch: 1, seq: 1, command: { kind: 'move', unitIds: [own.id], x: 400, y: 300 } }, aCookie)).json();
  assert.equal(command.ok, true);
  const stolen = await call('/api/command', { code, protocol: 1, epoch: 1, seq: 1, command: { kind: 'move', unitIds: [own.id], x: 500, y: 300 } }, bCookie);
  assert.equal(stolen.status, 400);
  assert.equal((await call(`/api/state?code=${code}`)).status, 401);
  assert.equal((await (await call('/api/leave', { code }, aCookie)).json()).ok, true);
  console.log(JSON.stringify({ result: 'passed', transport: 'real localhost HTTP sockets', automatedGuestSessions: 2, humanParticipants: 0, assetPaths: assetPaths.map(a => a[0]), checks: ['assets', 'create', 'join', 'independent cookies', 'own command accepted', 'opponent command rejected', 'unauthenticated view rejected', 'leave'] }, null, 2));
} finally {
  server.closeAllConnections();
  server.close();
}
