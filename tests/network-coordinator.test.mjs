import test from "node:test";
import assert from "node:assert/strict";
import { NetworkCoordinator } from "../public/network-coordinator.mjs";
import { createMatch, enqueueCommand, step, snapshotFor } from "../shared/sim.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function snapshot(tick, queued = 0, applied = 0, phase = "playing") {
  return { tick, phase, self: { lastQueuedSeq: queued, lastAppliedSeq: applied } };
}

test("later commands cannot overtake a pending request", async () => {
  const coordinator = new NetworkCoordinator();
  const firstResponse = deferred();
  const calls = [];
  const first = coordinator.enqueue(async (seq) => { calls.push(seq); return firstResponse.promise; });
  const second = coordinator.enqueue(async (seq) => { calls.push(seq); return { accepted: true }; });
  await flush();
  assert.deepEqual(calls, [1]);
  firstResponse.resolve({ accepted: true });
  await Promise.all([first, second]);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(coordinator.pending, 0);
});

test("snapshot gate accepts tick zero, rejects null and stale state, and resets per generation", () => {
  const coordinator = new NetworkCoordinator();
  assert.equal(coordinator.acceptSnapshot(null), false);
  assert.equal(coordinator.acceptSnapshot(snapshot(null)), false);
  assert.equal(coordinator.acceptSnapshot(snapshot(undefined)), false);
  assert.equal(coordinator.acceptSnapshot(snapshot(NaN)), false);
  assert.equal(coordinator.acceptSnapshot(snapshot(0)), true);
  assert.equal(coordinator.acceptSnapshot(snapshot(7, 3, 2)), true);
  assert.equal(coordinator.acceptSnapshot(snapshot(6, 100, 100)), false);
  assert.equal(coordinator.acceptSnapshot(snapshot(0)), false);
  assert.equal(coordinator.sequence, 3);
  const oldGeneration = coordinator.generation;
  coordinator.reset();
  assert.equal(coordinator.acceptSnapshot(snapshot(100, 80, 80), oldGeneration), false);
  assert.equal(coordinator.sequence, 0);
  assert.equal(coordinator.acceptSnapshot(snapshot(0)), true);
});

test("resume reserves new sequences above queued, applied and locally issued values", async () => {
  const coordinator = new NetworkCoordinator();
  coordinator.acceptSnapshot(snapshot(0, 8, 5));
  const calls = [];
  await coordinator.enqueue(async (seq) => { calls.push(seq); return {}; });
  coordinator.acceptSnapshot(snapshot(1, 7, 6));
  await coordinator.enqueue(async (seq) => { calls.push(seq); return {}; });
  coordinator.acceptSnapshot(snapshot(2, 14, 12));
  await coordinator.enqueue(async (seq) => { calls.push(seq); return {}; });
  assert.deepEqual(calls, [9, 10, 15]);
});

test("reset cancels unsent old-session commands and ignores an old in-flight response", async () => {
  const coordinator = new NetworkCoordinator();
  const oldResponse = deferred();
  const calls = [];
  const first = coordinator.enqueue(async (seq, generation) => { calls.push(["old", seq, generation]); return oldResponse.promise; });
  const queued = coordinator.enqueue(async () => { calls.push(["must-not-send"]); return {}; });
  await flush();
  coordinator.reset();
  const fresh = coordinator.enqueue(async (seq, generation) => { calls.push(["new", seq, generation]); return {}; });
  await fresh;
  oldResponse.resolve({});
  assert.equal((await first).canceled, true);
  assert.equal((await queued).canceled, true);
  assert.deepEqual(calls, [["old", 1, 0], ["new", 1, 1]]);
  assert.equal(coordinator.pending, 0);
});

test("lost acceptance response retries the same sequence without spending or training twice", async () => {
  const state = createMatch({ seed: 256, seats: [
    { id: "p1", name: "One", team: 1, bot: false },
    { id: "p2", name: "Two", team: 2, bot: false }
  ] });
  const initial = snapshotFor(state, "p1");
  const hall = initial.entities.find((e) => e.kind === "hall");
  const worker = initial.entities.find((e) => e.kind === "worker");
  const coordinator = new NetworkCoordinator();
  const attempts = [];
  const training = { kind: "train", buildingId: hall.id, unitKind: "worker" };
  let loseResponse = true;
  const first = coordinator.enqueue(async (seq) => {
    attempts.push(seq);
    const result = enqueueCommand(state, { playerId: "p1", seq, executeTick: state.tick + 1, command: training });
    assert.equal(result.ok, true);
    step(state);
    if (loseResponse) { loseResponse = false; throw new Error("Response lost after acceptance"); }
    return { snapshot: snapshotFor(state, "p1") };
  });
  const second = coordinator.enqueue(async (seq) => {
    attempts.push(seq);
    const result = enqueueCommand(state, { playerId: "p1", seq, executeTick: state.tick + 1, command: { kind: "stop", unitIds: [worker.id] } });
    assert.equal(result.ok, true);
    step(state);
    return {};
  });
  await Promise.all([first, second]);
  step(state, 65);
  const final = snapshotFor(state, "p1");
  assert.deepEqual(attempts, [1, 1, 2]);
  assert.equal(final.self.food, initial.self.food - 30);
  assert.equal(final.entities.filter((e) => e.kind === "worker").length, initial.entities.filter((e) => e.kind === "worker").length + 1);
});

test("unconfirmed transport failure pauses later orders until state recovery, then retries the original sequence", async () => {
  let uncertainCalls = 0;
  const coordinator = new NetworkCoordinator({ onUncertain: () => { uncertainCalls++; } });
  const calls = [];
  let tries = 0;
  const first = coordinator.enqueue(async (seq) => {
    calls.push(seq);
    if (++tries <= 2) throw new Error("Transport unavailable");
    return { accepted: true };
  });
  const second = coordinator.enqueue(async (seq) => { calls.push(seq); return {}; });
  await flush();
  assert.deepEqual(calls, [1, 1]);
  assert.equal(uncertainCalls, 1);
  assert.equal(coordinator.pending, 2);
  coordinator.acceptSnapshot(snapshot(3, 0, 0));
  await Promise.all([first, second]);
  assert.deepEqual(calls, [1, 1, 1, 2]);
});

test("definitive HTTP rejection does not retry or stall following orders", async () => {
  const coordinator = new NetworkCoordinator();
  const calls = [];
  const first = coordinator.enqueue(async (seq) => {
    calls.push(seq);
    const error = new Error("Invalid target");
    error.status = 400;
    throw error;
  });
  const rejected = assert.rejects(first, /Invalid target/);
  const second = coordinator.enqueue(async (seq) => { calls.push(seq); return {}; });
  await Promise.all([rejected, second]);
  assert.deepEqual(calls, [1, 2]);
});

test("terminal state cancels a recovery barrier and prevents snapshot or command resurrection", async () => {
  const coordinator = new NetworkCoordinator();
  const first = coordinator.enqueue(async () => { throw new Error("Network unavailable"); });
  let laterSent = false;
  const second = coordinator.enqueue(async () => { laterSent = true; return {}; });
  await flush();
  assert.equal(coordinator.acceptSnapshot(snapshot(8, 1, 1, "finished")), true);
  assert.equal((await first).canceled, true);
  assert.equal((await second).canceled, true);
  assert.equal(laterSent, false);
  assert.equal(coordinator.acceptSnapshot(snapshot(8, 1, 1, "playing")), false);
  assert.equal((await coordinator.enqueue(async () => {})).canceled, true);
});
