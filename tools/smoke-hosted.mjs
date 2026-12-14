// SPDX-License-Identifier: Apache-2.0
// Small automated protocol check. This is not a human playtest or load test.
// Usage: RTS_BASE_URL=https://your-game.example node tools/smoke-hosted.mjs
// Optional: RTS_DEPLOYMENT_ID=<32-hex-or-UUID> to label the JSON evidence.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const MAX_REQUESTS = 40; // Includes cleanup; comfortably below the 50-request ceiling.
const REQUEST_TIMEOUT_MS = 5_000; // Below the room's 10-second request-gap bound.
const SAFE_CODE = /^[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/;
const SAFE_ERRORS = new Set(['rooms_full', 'create_rate_limited', 'rate_limited', 'room_full', 'room_ended', 'room_waiting', 'room_not_found', 'session_required', 'origin_rejected', 'not_your_building', 'not_your_unit', 'invalid_command', 'invalid_sequence', 'protocol_mismatch', 'invalid_json', 'json_required', 'request_too_large', 'server_error', 'stale_or_conflicting_sequence', 'match_finished', 'worker_required', 'command_queue_full', 'unknown_player', 'admission_failed']);
const SAFE_PHASES = new Set(['waiting', 'playing', 'ended', 'aborted', 'finished']);

function sanitizedResponse(status, body) {
  return {
    status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    error: body?.error === undefined ? null : SAFE_ERRORS.has(body.error) ? body.error : 'unrecognized_error',
    phase: SAFE_PHASES.has(body?.phase) ? body.phase : null,
  };
}

function cleanupConfirmed(response) {
  return response.status === 200 && response.body.ok === true && ['ended', 'aborted'].includes(response.body.phase);
}

function validatedOrigin(value) {
  if (!value) throw new Error('RTS_BASE_URL is required. Set it to the hosted HTTPS origin.');
  let url;
  try { url = new URL(value); } catch { throw new Error('RTS_BASE_URL must be a valid HTTPS origin.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('RTS_BASE_URL must be an HTTPS origin without credentials, path, query or fragment.');
  }
  return url.origin;
}

export async function runHostedSmoke({ baseURL, deploymentId = null, fetchFn = fetch } = {}) {
  const origin = validatedOrigin(baseURL);
  if (deploymentId && !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(deploymentId)) {
    throw new Error('RTS_DEPLOYMENT_ID must be a deployment UUID or 32-character hexadecimal identifier.');
  }
  const packageInfo = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const report = {
    schemaVersion: 1,
    test: 'hosted-api-smoke',
    version: packageInfo.version,
    deploymentId,
    executedAtUtc: new Date().toISOString(),
    outcome: 'pending',
    execution: 'automated HTTPS clients; not a human playtest or load test',
    humanParticipants: 0,
    authenticatedSeatsExercised: 0,
    requestCount: 0,
    maximumRequests: MAX_REQUESTS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    assertions: [],
    cleanup: { attempted: false, confirmed: false },
  };
  let code = null;
  let stage = 'create_room';
  let unexpectedFailure = false;
  let lastObservedResponse = null;

  function client() {
    const cookies = new Map();
    return async (path, body, extraHeaders = {}) => {
      if (report.requestCount >= MAX_REQUESTS) throw new Error('request_limit');
      report.requestCount++;
      lastObservedResponse = null;
      const response = await fetchFn(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: origin,
          Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
      lastObservedResponse = sanitizedResponse(response.status);
      const cookie = response.headers.get('set-cookie');
      if (cookie) {
        const [name, value] = cookie.split(';')[0].split('=');
        if (value) cookies.set(name, value); else cookies.delete(name);
      }
      const parsed = await response.json();
      lastObservedResponse = sanitizedResponse(response.status, parsed);
      return {
        status: response.status,
        cookie,
        body: parsed,
        retryAfter: Number(response.headers.get('retry-after')) || null,
      };
    };
  }

  function check(id, description, passed) {
    report.assertions.push({ id, description, passed: Boolean(passed), ...(!passed && lastObservedResponse ? { observed: lastObservedResponse } : {}) });
    if (!passed) { stage = id; throw new Error('assertion_failed'); }
  }

  const one = client(), two = client(), stranger = client();
  try {
    const created = await one('/api/create', { name: 'AutomatedQA one' });
    if (SAFE_CODE.test(created.body.code || '')) code = created.body.code;
    if (created.status === 429) {
      report.outcome = 'admission_limited';
      report.admissionReason = ['rooms_full', 'create_rate_limited', 'rate_limited'].includes(created.body.error) ? created.body.error : 'admission_limited';
      report.retryAfterSeconds = created.retryAfter;
    } else {
      check('create_waiting', 'Creation assigns p1 and a waiting room.', created.status === 200 && code && created.body.phase === 'waiting' && created.body.playerId === 'p1');
      report.authenticatedSeatsExercised = 1;
      check('cookie_attributes', 'Room cookie is Secure, HttpOnly and SameSite=Strict.', created.cookie?.includes('HttpOnly') && created.cookie.includes('SameSite=Strict') && created.cookie.includes('Secure'));

      stage = 'resume_owner';
      const resumed = await one('/api/join', { code, name: 'AutomatedQA resume' });
      check('resume_owner', 'The same cookie resumes p1 without claiming p2.', resumed.body.resumed === true && resumed.body.playerId === 'p1' && resumed.body.phase === 'waiting');
      stage = 'join_second_seat';
      const joined = await two('/api/join', { code, name: 'AutomatedQA two' });
      check('join_second_seat', 'A separate cookie claims p2 and starts the match.', joined.status === 200 && joined.body.playerId === 'p2' && joined.body.phase === 'playing');
      report.authenticatedSeatsExercised = 2;

      stage = 'visibility';
      const state = await one('/api/state?code=' + code);
      check('playing_before_ownership', 'The authenticated room is playing immediately before the ownership probe.', state.status === 200 && state.body.ok === true && state.body.phase === 'playing');
      const self = state.body.snapshot;
      const ownHall = self.entities.find((entity) => entity.kind === 'hall' && entity.ownerId === 'p1');
      const enemyHall = joined.body.snapshot.entities.find((entity) => entity.kind === 'hall' && entity.ownerId === 'p2');
      check('hidden_entities', 'The initial p1 snapshot excludes hidden p2 entities.', !self.entities.some((entity) => entity.ownerId === 'p2'));
      const enemyDeposits = self.deposits.filter((deposit) => deposit.x > 640);
      check('hidden_depletion', 'Hidden enemy deposit depletion is omitted or null.', enemyDeposits.length > 0 && enemyDeposits.every((deposit) => deposit.remaining === null || deposit.remaining === undefined));

      stage = 'ownership';
      const forged = await one('/api/command', {
        code, protocol: 1, epoch: 1, seq: 1, playerId: 'p2',
        command: { kind: 'train', buildingId: enemyHall.id, unitKind: 'worker' },
      });
      report.ownershipCheck = sanitizedResponse(forged.status, forged.body);
      check('ownership', 'A forged player ID cannot train from the other settlement.', forged.status === 400 && forged.body.error === 'not_your_building');
      const command = { code, protocol: 1, epoch: 1, seq: 1, command: { kind: 'train', buildingId: ownHall.id, unitKind: 'worker' } };
      stage = 'training';
      check('training', 'A valid owned training command is accepted.', (await one('/api/command', command)).body.accepted === true);
      stage = 'duplicate_retry';
      check('duplicate_retry', 'An identical sequence and command retry is accepted.', (await one('/api/command', command)).body.accepted === true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      stage = 'applied_once';
      const applied = await one('/api/state?code=' + code);
      check('applied_once', 'The duplicate training command is applied and charged only once.', applied.body.snapshot.self.lastAppliedSeq === 1 && applied.body.snapshot.self.food === 90);
      check('fixed_ticks', 'Authoritative simulation ticks advance.', applied.body.snapshot.tick > 0);
      stage = 'movement';
      const movement = await one('/api/command', {
        code, protocol: 1, epoch: 1, seq: 2,
        command: { kind: 'move', unitIds: [self.entities.find((entity) => entity.kind === 'worker').id], x: 300, y: 340 },
      });
      check('movement', 'A valid owned movement command is accepted.', movement.body.accepted === true);

      // Negative probes do not keep a room active. Count bounded authenticated
      // heartbeats between them so transport delays do not invalidate the test.
      stage = 'third_seat';
      const full = await stranger('/api/join', { code, name: 'AutomatedQA third' });
      check('third_seat', 'A third seat is refused with HTTP 409.', full.status === 409 && full.body.error === 'room_full');
      stage = 'heartbeat_before_private_state';
      const heartbeatOne = await one('/api/state?code=' + code);
      check('heartbeat_before_private_state', 'The owned room remains playing before the unauthenticated probe.', heartbeatOne.status === 200 && heartbeatOne.body.phase === 'playing');
      stage = 'private_state';
      const privateState = await stranger('/api/state?code=' + code);
      check('private_state', 'An unauthenticated state request is refused with HTTP 401.', privateState.status === 401);
      stage = 'heartbeat_before_origin';
      const heartbeatTwo = await one('/api/state?code=' + code);
      check('heartbeat_before_origin', 'The owned room remains playing before the foreign-origin probe.', heartbeatTwo.status === 200 && heartbeatTwo.body.phase === 'playing');
      stage = 'same_origin';
      const foreign = await one('/api/state?code=' + code, undefined, { Origin: 'https://invalid.example' });
      check('same_origin', 'A foreign Origin is refused with HTTP 403.', foreign.status === 403);

      stage = 'leave';
      report.cleanup.attempted = true;
      const left = await one('/api/leave', { code });
      report.cleanup.confirmed = cleanupConfirmed(left);
      report.cleanup.observed = sanitizedResponse(left.status, left.body);
      check('leave', 'Leaving ends the room and clears the owner cookie.', report.cleanup.confirmed && left.cookie?.includes('Max-Age=0'));
      stage = 'peer_terminal';
      const peer = await two('/api/state?code=' + code);
      check('peer_terminal', 'The other seat receives ended/player_left.', peer.status === 200 && peer.body.phase === 'ended' && peer.body.terminalReason === 'player_left');
      report.outcome = 'passed';
    }
  } catch (error) {
    unexpectedFailure = true;
    report.outcome = 'failed';
    // Never copy raw server replies, URLs, codes, cookies, tokens or fetch causes.
    report.failure = { stage, kind: error.message === 'assertion_failed' ? 'assertion_failed' : 'request_or_response_error', ...(lastObservedResponse ? { observed: lastObservedResponse } : {}) };
  } finally {
    if (code && !report.cleanup.confirmed) {
      report.cleanup.attempted = true;
      try {
        const left = await one('/api/leave', { code });
        report.cleanup.confirmed = cleanupConfirmed(left);
        report.cleanup.observed = sanitizedResponse(left.status, left.body);
      } catch { report.cleanup.confirmed = false; }
    }
    report.assertionsPassed = report.assertions.filter((assertion) => assertion.passed).length;
    report.assertionsTotal = report.assertions.length;
    report.completedAtUtc = new Date().toISOString();
  }
  if (unexpectedFailure || (code && !report.cleanup.confirmed)) report.outcome = 'failed';
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = await runHostedSmoke({ baseURL: process.env.RTS_BASE_URL, deploymentId: process.env.RTS_DEPLOYMENT_ID || null });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.outcome === 'passed' ? 0 : report.outcome === 'admission_limited' ? 2 : 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
