// SPDX-License-Identifier: Apache-2.0
// Commands keep one sequence across ambiguous retries. A later order cannot
// overtake an unconfirmed order. All work and snapshots belong to one session.
export class NetworkCoordinator {
  constructor({ attempts = 2, maxPending = 32, onUncertain = () => {} } = {}) {
    this.attempts = attempts;
    this.maxPending = maxPending;
    this.onUncertain = onUncertain;
    this.generation = 0;
    this.sequence = 0;
    this.lastTick = -1;
    this.pending = 0;
    this.closed = false;
    this.tail = Promise.resolve();
    this.recovery = null;
  }

  reset() {
    if (this.recovery) this.recovery.resolve(false);
    this.recovery = null;
    this.generation++;
    this.sequence = 0;
    this.lastTick = -1;
    this.pending = 0;
    this.closed = false;
    this.tail = Promise.resolve();
    return this.generation;
  }

  finish() {
    this.closed = true;
    if (this.recovery) this.recovery.resolve(false);
    this.recovery = null;
  }

  acceptSnapshot(snapshot, generation = this.generation) {
    if (generation !== this.generation || !snapshot || !snapshot.self) return false;
    if (!Number.isSafeInteger(snapshot.tick) || snapshot.tick < 0 || snapshot.tick < this.lastTick) return false;
    if (this.closed && snapshot.phase !== "finished") return false;
    this.lastTick = snapshot.tick;
    for (const value of [snapshot.self.lastQueuedSeq, snapshot.self.lastAppliedSeq]) {
      if (Number.isSafeInteger(value) && value >= 0) this.sequence = Math.max(this.sequence, value);
    }
    if (snapshot.phase === "finished") {
      this.finish();
    } else if (this.recovery && snapshot.phase === "playing") {
      // A state response proves the transport is available again. Retry the
      // exact unresolved command; a sequence high-water mark alone is not an
      // acknowledgment of that command's fingerprint.
      const recovery = this.recovery;
      this.recovery = null;
      recovery.resolve(true);
    }
    return true;
  }

  enqueue(dispatch) {
    if (this.closed) return Promise.resolve({ canceled: true });
    if (this.pending >= this.maxPending) return Promise.reject(new Error("Too many pending orders. Wait for your connection."));
    const generation = this.generation;
    const seq = ++this.sequence;
    this.pending++;
    const current = () => generation === this.generation && !this.closed;
    const run = async () => {
      if (!current()) return { canceled: true };
      while (current()) {
        let lastError;
        for (let attempt = 0; attempt < this.attempts; attempt++) {
          if (!current()) return { canceled: true };
          try {
            const data = await dispatch(seq, generation);
            if (!current()) return { canceled: true };
            return { canceled: false, data, seq, generation };
          } catch (error) {
            if (!current()) return { canceled: true };
            // A client-error response definitively rejected this submission.
            // Transport/server failures can have lost an accepted response.
            if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) throw error;
            lastError = error;
          }
        }
        if (!current()) return { canceled: true };
        const retry = await new Promise((resolve) => {
          this.recovery = { resolve, generation, seq };
          try { this.onUncertain(lastError); } catch {}
        });
        if (!retry || !current()) return { canceled: true };
      }
      return { canceled: true };
    };
    const operation = this.tail.then(run);
    this.tail = operation.catch(() => {});
    return operation.finally(() => {
      if (generation === this.generation) this.pending--;
    });
  }
}
