# ADR 0001 — Complete a dependency-free vertical slice

Date: 2026-12-14. Status: accepted for the first pre-alpha only.

## Decision

Use a pure JavaScript ES-module fixed-step simulation, original Canvas artwork,
same-origin HTTP commands and full visibility-filtered snapshots for the first
complete game. Share the room authority between a portable Node server and a
small Cloudflare deployment. Keep the client, simulation and transport separate.

The available development runtime has Node but no Rust toolchain or browser
rendering dependencies. A dependency-free slice makes source distribution and
independent hosting immediately reproducible. It also allows deterministic tests
without a live server. These constraints are an implementation choice for this
spike, not evidence that JavaScript, Canvas, JSON or polling meet the final scale.

## Deliberate scope

Two seats, a mirrored map, food/timber, gathering and deposit, construction,
training, combat and three capture sites. The first scenario lasts up to eight
minutes and ends at 60 points, or by the documented timeout/elimination rules.
It is prominently labeled as a short pre-alpha skirmish. The planning baseline's
15–30 minute small matches and 45–60 minute large matches remain future tuning.

The mobile cap is 24 simulated entities per player; decorative squad figures are
not additional simulated soldiers. Two human seats are the implementation limit,
not a result from an independent human playtest. A bot is labeled wherever used.

## Consequences

Full snapshots avoid delta-baseline ambiguity. The server derives a seat from a
guest session and validates commands against authoritative state. A bounded room
pool controls initial exposure. HTTP polling is temporary: latency, egress and
device frame time must be measured before expanding population.

The production Rust/PixiJS/binary-WSS choice remains provisional until the planned
engine comparison. Crash recovery, durable command logs, ranked play, multiplayer
backfill, alliances, pathfinding at thousands of entities, moderation and the
town-rebuild token are not inferred from this slice.

## Review trigger

Complete structured first-session playtests, an independent self-host run, and a
head-to-head engine/transport experiment before raising the published player cap.
Record measured results and the new decision in a successor ADR.
