// SPDX-License-Identifier: Apache-2.0
import { performance } from 'node:perf_hooks';
import { platform, arch, cpus } from 'node:os';
import { createHash } from 'node:crypto';
import { createMatch, step, snapshotFor, canonicalState } from '../shared/sim.mjs';

const state = createMatch({ seed: 20261214, seats: [
  { id: 'p1', name: 'Benchmark bot 1', team: 1, bot: true },
  { id: 'p2', name: 'Benchmark bot 2', team: 2, bot: true },
], maxTicks: 9600 });
const tickDurations = [];
const started = performance.now();
let peakEntities = 0;
let peakSnapshotBytes = 0;
while (state.phase === 'playing' && state.tick < 9600) {
  const start = performance.now();
  step(state, 1);
  tickDurations.push(performance.now() - start);
  if (state.tick % 100 === 0) {
    peakEntities = Math.max(peakEntities, state.entities.length);
    peakSnapshotBytes = Math.max(peakSnapshotBytes, Buffer.byteLength(JSON.stringify(snapshotFor(state, 'p1'))));
  }
}
const elapsedMs = performance.now() - started;
tickDurations.sort((a, b) => a - b);
const percentile = p => tickDurations[Math.min(tickDurations.length - 1, Math.floor(tickDurations.length * p))] || 0;
console.log(JSON.stringify({
  kind: 'synthetic_two_bot_simulation_only',
  humanParticipants: 0,
  sameMatchSeats: 2,
  seed: 20261214,
  runtime: process.version,
  platform: platform(), arch: arch(), cpu: cpus()[0]?.model,
  ticksExecuted: tickDurations.length,
  simulatedSeconds: state.tick / 20,
  elapsedMs: Number(elapsedMs.toFixed(3)),
  tickP50Ms: Number(percentile(.5).toFixed(4)),
  tickP95Ms: Number(percentile(.95).toFixed(4)),
  tickP99Ms: Number(percentile(.99).toFixed(4)),
  peakEntities,
  peakPlayerSnapshotBytes: peakSnapshotBytes,
  phase: state.phase,
  result: state.result,
  canonicalSha256: createHash('sha256').update(canonicalState(state)).digest('hex'),
  limitations: ['No network or rendering in this benchmark', 'Two bots are not two human playtest participants', 'No 128/256-player inference', 'Timing includes this runtime and scenario only']
}, null, 2));
if (state.phase !== 'finished') process.exitCode = 1;
