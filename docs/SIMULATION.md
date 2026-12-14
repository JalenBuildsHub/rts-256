# First playable simulation

This document describes the implemented two-seat prototype. It does not establish 128- or 256-player support. The long-running program still requires the engine comparison, representative performance measurements, real human events, production networking, and recovery gates.

## Public module

`shared/sim.mjs` is an ES module that can run in Node or a browser. It has no dependencies, I/O, wall-clock reads, DOM access, or unseeded randomness.

```js
import {
  createMatch, enqueueCommand, step, snapshotFor,
  canonicalState, RULES, COMMAND_COSTS,
} from './shared/sim.mjs';

const state = createMatch({
  seed: 12345,
  seats: [
    { id: 'p1', name: 'You', team: 1, bot: false },
    { id: 'p2', name: 'Practice rival', team: 2, bot: true },
  ],
  maxTicks: 9600,
});
```

Exactly two seats with distinct string IDs and distinct integer teams are supported. `createMatch` returns a new independent state, initially `phase: 'playing'` and `tick: 0`. A transport adapter can keep its room in a separate waiting state and refrain from stepping until players are ready.

`step(state, ticks = 1)` advances whole logical ticks, mutates the state, and returns it. At 20 Hz, one tick represents 50 milliseconds. Finished matches stop advancing. The caller owns scheduling and must not silently skip logical ticks.

`snapshotFor(state, playerId)` returns a JSON-safe player view. Renderers and normal network clients must receive this view rather than the global state. `canonicalState(state)` returns stable JSON for diagnostics and repeatability tests, **not** for ordinary player delivery.

## Rules and starting state

| Rule | Implemented value |
| --- | --- |
| Map | 1280 × 800 logical pixels |
| Hall positions | (160, 400) and (1120, 400) |
| Starting mobile units | Three workers and one spear squad per seat |
| Starting resources | 120 food, 160 timber per seat |
| Maximum duration | 9,600 ticks / eight minutes |
| Score victory | 60 points |
| Control sites | (640, 176), (640, 400), (640, 624) |
| Capture | 400 eligible ticks / 20 seconds |
| Site scoring | One point per 100 eligible ticks / five seconds |
| Mobile budget | 24 existing and reserved training slots per player |
| Building budget | 12 buildings, including halls and unfinished foundations |
| Worker cargo | 20 resource units |

The practice bot starts playing immediately. This is a short competitive practice match, not a paced tutorial or a validated difficulty setting.

### Command costs and production

| Action | Food | Timber | Work or production time |
| --- | ---: | ---: | --- |
| Build barracks | 0 | 100 | 120 construction ticks with a worker in range |
| Build tower | 0 | 75 | 100 construction ticks with a worker in range |
| Train worker at hall | 30 | 0 | 60 ticks |
| Train spear at barracks | 40 | 20 | 100 ticks |
| Train archer at barracks | 35 | 30 | 100 ticks |

Costs are exported as `COMMAND_COSTS.build` and `COMMAND_COSTS.train`, and also as `RULES.costs`. Durations are `RULES.buildTicks` and `RULES.trainTicks`. These objects are frozen.

Workers travel to finite deposits, gather two resource units per eight gathering ticks, carry them, and return to an owned completed hall. Carried goods are not spendable until deposited. A worker carrying one resource must deposit it before collecting a different kind. Killing a carrier loses its cargo.

Construction consumes resources when the foundation is created. A worker must reach the foundation and remain assigned to advance construction. Reissuing the same building kind at the position of an owned unfinished foundation resumes work without charging again. New construction cannot overlap a mobile unit, another building, a deposit, or a control-site center. Destroyed construction and production queues do not refund their costs in this prototype.

Training reserves a population slot as soon as the command executes. Completed production waits if no valid spawn location is available. A building cannot train before construction finishes.

## Commands and acknowledgments

```js
const result = enqueueCommand(state, {
  playerId: 'p1',
  seq: 1,
  executeTick: state.tick + 1,
  command: { kind: 'move', unitIds: ['e5'], x: 640, y: 176 },
});
// { ok: true } or { ok: false, error: 'code' }
```

The server adapter must derive `playerId` from its session; an untrusted client cannot choose its authority. A sequence must be a positive safe integer. New commands must have increasing sequence numbers, execute within the next 20 ticks, and fit the bounded pending queue. A duplicate accepted sequence with an identical payload does not execute twice; conflicting reuse is rejected.

| Kind | Payload |
| --- | --- |
| `move` | `unitIds`, `x`, `y` |
| `gather` | worker `unitIds`, `depositId` |
| `build` | `workerId`, `buildingKind: 'barracks' \| 'tower'`, `x`, `y` |
| `train` | `buildingId`, `unitKind: 'worker' \| 'spear' \| 'archer'` |
| `attack` | `unitIds`, currently visible enemy `targetId` |
| `stop` | `unitIds` |

A successful enqueue acknowledges queuing, not successful purchase or execution. Ownership, target visibility, costs, population, construction, and production requirements are checked again at execution. Results appear in the player's bounded `commandResults` list as `{ seq, ok, error? }`. `self.lastQueuedSeq` includes accepted commands still awaiting execution, while `self.lastAppliedSeq` includes rejected execution attempts so the caller can reconcile them. After refresh or resume, initialize the next outbound sequence above the maximum of both server values and the locally retained sequence; this prevents reusing an accepted pending sequence.

## Simulation order and movement

Each tick applies due commands in `(executeTick, playerId, seq)` order, advances production, performs worker work and movement, resolves combat, advances objectives, checks victory, and then generates bot intentions for the next tick.

Entity IDs are stable strings. Positions are stored as integers. Seeded xorshift32 randomness and its current state are included in the JSON world. Navigation caches are derived from world state and are not required to restore a match.

Navigation uses a small 20-pixel grid, fixed neighbor order, and cached paths around circular building footprints. Mobile units do not have mutual collision avoidance in this slice. There are no terrain obstacles, formations with independent soldiers, or production-scale navigation optimizations. These are explicit limits, not a benchmark shortcut presented as complete RTS pathfinding.

Combat selects legal visible targets, applies cooldowns, and accumulates damage before removing defeated entities. Spear and archer squads can fight; a tower and a hall defend within range. Workers attack only when explicitly ordered. If an explicit enemy target disappears from vision, the unit can travel to its last seen position without tracking its hidden live position.

## Capture and victory

Only spear and archer squads can capture. Workers and buildings do not contribute capture presence.

One team's military presence advances capture. Both teams present pause existing capture progress and the score clock. An empty site resets unfinished capture progress. If a different team becomes the sole challenger, its capture begins from zero. A captured site retains ownership without a garrison and scores while not being challenged. A new owner starts a fresh five-second score clock.

Victory occurs at 60 points, by leading when the eight-minute clock expires, or when the opposing team has no hall, no mobile units, and no remaining paid production in a completed building. Hall destruction alone does not defeat a surviving army. Equal scores at the time limit, or simultaneous elimination, produce a draw.

`state.result` and the view's `result` are either `null` or:

```js
{ winnerTeam: 1 /* or 2 or null */, reason: 'score', tick: 6400 }
// reasons: score, time, elimination, draw
```

## Player view and fog

The JSON view contains:

- `protocol`, `tick`, `tickRate`, `phase`, `width`, `height`, `remainingTicks`, and `result`.
- `self`: `playerId`, `team`, `food`, `timber`, `mobileCount`, `queuedMobileCount`, `mobileCap`, `buildingCount`, `buildingCap`, `lastQueuedSeq`, and `lastAppliedSeq`.
- `players`: public `id`, `name`, `team`, `score`, and `bot` fields.
- `entities`: owned or currently visible units and buildings; position, type, ownership, health, and visible construction progress.
- Own entities additionally contain `order`, production `queue`, and `cargo: {kind, amount, capacity}`. Those private fields are omitted for enemies.
- `deposits`: intentionally public positions and types. `remaining` is a number only under current vision and `null` otherwise. Null means unknown, not depleted.
- `sites`: public ownership, capture progress, and contested state.
- `vision`: the player's current `{x, y, radius}` visibility circles.
- `commandResults`: the player's recent execution results.

The bot uses its own economy, owned units, public site information, and visible enemies. When choosing deposits, an unseen quantity is treated as unknown rather than read from the hidden world. The bot uses the same validated command queue. It continues commanding a surviving army after losing its hall.

## Verification and limits

Run:

```sh
node --test tests/sim.test.mjs
```

The 17 simulation tests cover funded costs and duplicate prevention, overspending queued purchases, refresh while an accepted command is pending, gathering and deposit conservation, worker-dependent construction and resume, safe foundation placement, population/building caps, military-only contested capture, combat, survival after hall loss, queued reinforcements, fog and hidden stocks, deterministic replay, JSON checkpoint continuation, complete bot matches, a clean reset, and time-limit termination.

The JSON continuation test establishes that this simulation can resume from an exact copied state. It does **not** establish durable storage, crash recovery, ownership fencing, authenticated reconnect, network reliability, human-playtest quality, or 256-player capability. Those belong to the adapters and later program gates.

The local practice mode runs a complete world on the user's device and is not a competitive anti-cheat boundary. Online play must keep global state on the authoritative server and deliver only `snapshotFor` results.
