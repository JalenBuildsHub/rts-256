# Deploying the bounded pre-alpha

This repository contains a **two-seat, four-room pre-alpha** and a separate
single-player practice mode. It does not establish support for 128 or 256 people
in one match. Use the public capacity claim in `docs/STATUS.json`, and keep the
hosted admission limit at four rooms until a later reviewed gate changes it.

## Local or independent hosting

Install Node.js 22 or later. No application dependencies or database are needed
for the portable prototype.

```sh
npm run release:check
npm start
```

Open `http://localhost:8080`. **Find a match** searches public waiting rooms;
**Create invite** creates a private room. Allow agents defaults to ON in the
updated browser and saves the player's choice. OFF searches and joins only
human-only rooms, without silently broadening the choice. Open a **different
browser profile or device** for the second player. Two tabs in the same browser
profile share their room cookie and therefore resume the same seat. Public
rematches search again; private rematches create a fresh invitation. A source can
create at most one room per minute, so an immediate rematch may require a wait.

`PORT` and `HOST` configure the listener. `PUBLIC_ORIGIN` can set the canonical
origin behind a reverse proxy. Use HTTPS for public hosting and forward only
trusted client-address headers. The Node adapter uses in-memory stores; restarting
the process loses all rooms. The Cloudflare adapter below persists minimal room
metadata, but does not recover an interrupted simulation.

The service has no registration, email, chat, payments or third-party analytics.
Guest session cookies authenticate one seat in one room. Do not log cookies,
request bodies, player names or command payloads. Do not commit credentials or
deployment account identifiers.

## Hosted architecture and limits

`deploy/room.mjs` owns the same authoritative controller logic on both hosts.
The browser supplies commands; the server derives the player from the room
cookie, validates commands in the pure simulation and returns a visibility-filtered
snapshot. Client-supplied player IDs have no authority.

`deploy/worker.mjs` serves a small explicit static-asset map and forwards API calls
using Durable Object RPC:

| Binding | Exported class | Deterministic object identity | Responsibility |
| --- | --- | --- | --- |
| `LOBBY` | `Lobby` | `lobby-v1` | Persist four slot leases, public waiting claims and bounded admission-rate records |
| `MATCHES` | `Match` | `slot-0` through `slot-3` | Own one two-seat match and its session metadata |

Both classes use SQLite storage. A room code begins with `A`, `B`, `C` or `D`
to select one of these four fixed objects; a random suffix distinguishes each
lease. Unknown codes cannot create arbitrary Durable Object identities. A release
must match both slot and code, so a stale room cannot release its replacement.
The lobby coordinates creation, public search, seat claims and release. Normal
state polling goes straight to the appropriate match object. Private rooms are
excluded from public search. Five-second claim identities and deadlines fence
delayed allocation/join operations; stale operations cannot overwrite or release
a newer room. The Worker evaluates the clock when each remote operation executes.
If a join succeeded but only lobby bookkeeping failed, its successful reply and
session cookie are preserved. An uncertain admission is canceled using that
exact credential and deadline; persistent, bounded cancellation records prevent
a delayed operation from reviving the seat. The lobby inspects the authoritative
room before reclaiming an expired waiting entry, so failed bookkeeping cannot
evict a room that has already started. Cancellation records are capped at 64 per
room; saturation briefly refuses new admission until existing deadlines expire.

| Bound | Current value |
| --- | --- |
| Simultaneous rooms / seats per room | 4 / 2 |
| Mobile entities per person | 24, enforced by the simulation |
| Simulation step / recommended state polling | 20 Hz / 5 Hz, one request in flight |
| Waiting timeout / playing duration | 2 minutes / 8 minutes |
| Maximum slot lease from creation | 10 minutes |
| Maximum catch-up work per request | 40 complete simulation ticks |
| Maximum request gap or accumulated time debt | 10 seconds, then abort |
| JSON request body | 4,096 bytes |
| State requests per authenticated seat | Token bucket: 10/s, burst 12 |
| Commands per authenticated seat | Token bucket: 10/s, burst 16 |
| Join/resume requests per authenticated seat | Token bucket: 2/s, burst 4 |
| Unauthenticated requests per known room | Shared token bucket: 5/s, burst 8 |
| Successful room creations per source | One per 60 seconds; 128 short-lived source records maximum |
| Public searches per source | Token bucket: 1/s, burst 4; 128 short-lived records maximum |
| Allocation / waiting-seat claim | 5 seconds; expired claims are reclaimed on subsequent requests |

Source-based creation throttling uses a SHA-256 digest of Cloudflare's trusted
`CF-Connecting-IP` header, kept in the private registry until expiration. It is
a pseudonymous abuse-control record, not a claim of anonymization. A local host
must replace or strip untrusted forwarded address headers; absent a trusted
address, clients share a single creation bucket. Creation and search records
persist with the lobby; room-local token buckets are volatile and reset on a
process/object restart. The fixed room/seat cap is the primary
admission limit. These limits bound the prototype's admitted game work; they do
not guarantee a monetary spend ceiling or defeat distributed request abuse.

## Time and interruption behavior

The server does **not** rely on a permanent timer or a 50 ms Durable Object alarm.
Each valid state/command request advances due 50 ms simulation steps. It processes
at most 40 ticks per request and retains remaining time debt; it never silently
skips simulation ticks. At the expected 200 ms polling interval, this normally
advances four ticks. A second player joining starts the playing clock, and waiting
rooms do not advance.

If no player makes a useful request for more than 10 seconds, or catch-up debt
exceeds that bound, the room aborts with `request_gap` or `server_backlog`.
Browser background throttling, sleep and long network outages can therefore end
this pre-alpha match. At the wall-clock duration limit an incomplete simulation
aborts with `wall_time_limit`; a normally simulated match ends under its own
score, time, elimination or draw rules.

SQLite persists the room code, names, participant kinds, room policy, opaque
session secrets, seat claims, lease and lifecycle metadata. The simulation and
its queued commands remain in memory. After a
Durable Object restart, a waiting room can safely reconstruct tick zero. A room
that had started instead reports `phase: "aborted"`,
`terminalReason: "server_restart"`, and `snapshot: null`. Never represent this as
successful midgame recovery. Durable command logging, checkpoints, authority
fencing and reconnect recovery belong to later gates.

An abandoned waiting room expires after two minutes and is reclaimed when a
later request inspects the registry or the room. A playing room's fixed registry
lease expires after at most ten minutes from creation. Finished and explicitly
left rooms release their slot. A new room can
then replace that slot, after which its old code returns 404. The client should
stop polling after a terminal response.

## HTTP API contract

All POST endpoints require `Content-Type: application/json`. Browser calls must
be same-origin; no CORS access is granted. Requests with a different Origin or
`Sec-Fetch-Site: cross-site` are rejected. Non-browser requests without Origin
remain possible for independent clients, but still require the session cookie.

Room codes contain eight uppercase characters, with a first letter in `A–D`.
Input normalization accepts lowercase, whitespace and hyphens. Guest names are
1–24 characters with no control characters or angle-bracket markup.

| Method/path | Request | Result |
| --- | --- | --- |
| `GET /health` | None | Service/protocol and implemented limits; no sessions or room list |
| `POST /api/search` | `{ "name": "Player", "participantKind": "human", "allowAgents": true }` | Join a compatible public waiting room or create one; resume an existing public seat when authenticated |
| `POST /api/create` | `{ "name": "Player one", "participantKind": "human", "allowAgents": true, "visibility": "private" }` | Reserve one slot and return waiting state for `p1`; set its room cookie |
| `POST /api/join` | `{ "code": "A…", "name": "Player two", "participantKind": "human", "allowAgents": true }` | Claim `p2`, or resume the existing cookie's seat without replacing it |
| `GET /api/state?code=A…` | Room cookie | Advance bounded fixed steps and return this player's filtered state |
| `POST /api/command` | `{ "code": "A…", "protocol": 1, "epoch": 1, "seq": 1, "command": { … } }` | Validate and enqueue for the next authoritative tick |
| `POST /api/leave` | `{ "code": "A…" }` and room cookie | End the room, release its slot and clear this room's cookie |

Create, search, join, state and successful command replies use this common shape:

```json
{
  "ok": true,
  "code": "ABCDEFGH",
  "playerId": "p1",
  "epoch": 1,
  "participantKind": "human",
  "allowAgents": true,
  "visibility": "public",
  "occupiedSeats": 2,
  "phase": "playing",
  "snapshot": {}
}
```

`phase` is `waiting`, `playing`, `ended` or `aborted`. `snapshot` follows
`snapshotFor` in `shared/sim.mjs`; terminal interruption may return null. A terminal
reply may include `terminalReason`. A resumed join includes `resumed: true`.
`occupiedSeats` counts actual admitted seats, including after a waiting room
ends; simulation placeholders are not additional participants.
An accepted command includes `accepted: true` and the supplied `seq`. Acceptance
queues a command; resource/build validation at its execution tick can still fail,
and the client must inspect `snapshot.commandResults`. Duplicate identical
sequence/command pairs are idempotent; conflicting reuse is rejected. Sequence
numbers are positive safe integers and increase within the authenticated seat.

The per-room cookie is `rts_CODE`, with `HttpOnly`, `SameSite=Strict`, `Path=/api`,
a 12-minute maximum age and `Secure` over HTTPS. Tokens are never returned in
JSON. Cookie ownership is independent for separate browser profiles. The epoch
is fixed at 1 in this spike: a replacement match receives a new code; it is not
a recovered authority epoch.

The room's `allowAgents` policy is fixed at creation. Human OFF admits only to OFF
rooms; human ON can enter either policy; an agent can enter only an ON room.
The server stores `participantKind` for each seat, rejects later kind changes,
and exposes the kind in filtered `snapshot.players` for authoritative labels.
External agents have `bot: false`; built-in practice AI is a separate category.
Neither a name nor a `human` declaration proves personhood. This guest prototype
filters declared agents; it cannot reliably identify concealed automation.

For compatibility, an omitted `participantKind` means `human`, an omitted
`allowAgents` means **false**, and an omitted create `visibility` means `private`.
The updated browser explicitly submits true for its default-ON setting. An agent
must explicitly submit `participantKind: "agent", allowAgents: true`. Agents
receive the same filtered state and command/cost limits. See [AGENT-PLAY.md](AGENT-PLAY.md)
and the public `/agent-play.json` project contract for the reference client.

Agent admission to an OFF room returns `403 agent_not_allowed`; human OFF joining
an ON room returns `409 agent_policy_mismatch`; changing a stored session kind
returns `409 participant_kind_mismatch`. An expired competing search claim may
return `409 search_retry`; a retry must preserve the original kind and policy.
Internal claim identities and session tokens never appear in public JSON.

Errors use `{ "ok": false, "error": "machine_code", "message": "Readable text." }`.
Validation is 400, missing/invalid session is 401, rejected origin is 403, unknown
code is 404, wrong method is 405, full/waiting/ended conflict is 409, oversized
body is 413, unsupported content type is 415, and rate/admission limits are 429
with `Retry-After`. Terminal state polling returns **200** so the UI can show the
outcome. The service has no live test or administrative override endpoint.

## Cloudflare deployment using the API or connected tool

The checked-in `deploy/metadata.json` defines the main module, compatibility date,
bindings and SQLite class exports. This project intentionally does not require a
Wrangler configuration. The connected Cloudflare API can upload a dedicated
Worker without changing an account's paid plan or touching other applications.
The metadata describes technical resources; it is not authorization to buy a plan
or increase service limits.

Generate an asset module **from the repository's public files only**. Its default
export is a plain object mapping URL path to `{ body, contentType }`:

```js
export default {
  '/': { body: '<!doctype html>…', contentType: 'text/html; charset=utf-8' },
  '/index.html': { body: '<!doctype html>…', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { body: '…', contentType: 'text/css; charset=utf-8' },
  '/app.mjs': { body: '…', contentType: 'text/javascript; charset=utf-8' },
  '/network-coordinator.mjs': { body: '…', contentType: 'text/javascript; charset=utf-8' },
  '/agent-play.json': { body: '…', contentType: 'application/json; charset=utf-8' },
  '/shared/sim.mjs': { body: '…', contentType: 'text/javascript; charset=utf-8' }
};
```

Keep `deploy/assets.mjs` generated and out of source review when it merely
duplicates these files. The module upload contains:

1. `deploy/worker.mjs`, the main ES module.
2. `deploy/room.mjs`.
3. `shared/sim.mjs`, preserving its relative import path.
4. `deploy/assets.mjs`, the generated explicit asset map.

Use multipart `PUT /accounts/{account_id}/workers/scripts/{dedicated_name}`:
one `metadata` JSON part plus each named JavaScript module with
`application/javascript+module`. The export map declares `Lobby` and `Match` as
SQLite Durable Object classes, with bindings `LOBBY` and `MATCHES`. Preserve the
same class names and bindings on subsequent versions; do not replay an ad hoc
new migration tag with each deploy. If the current API rejects declarative exports,
stop and inspect the account/API response before changing storage or migration
semantics.

Enable the dedicated `workers.dev` endpoint only after a successful upload using
the script subdomain endpoint. Use an available existing account; never copy an
account ID or API token into the public repository. Source bundling may instead
use an ES-module bundler with `cloudflare:workers` marked external. Static Assets
is an appropriate future route for a larger client; the embedded map keeps this
first deploy self-contained.

After deployment, run `/health`, load all explicit assets, and complete a live
two-session create/join/state/command/leave round trip. Check the same-profile
resume, wrong-origin rejection, third-seat refusal and stopped-room behavior.
Confirm the UI in two independent sessions and complete a match before expanding
distribution. Record the actual deployment identifier, URL and evidence in the
release record; unit tests alone do not establish that the cloud wrapper runs.

## Rollback and operations

Keep the previous validated source and deployment identifier before updating.
Rollback to that compatible version if static assets, the API or gameplay fail.
An update or rollback may interrupt active pre-alpha matches; announce this in
the UI/release notes when practical. Never roll back to code that falsely resumes
an incomplete simulation. Keep storage/export changes separate and reviewed.

If abuse, quota errors or unexpected charges appear, disable the dedicated public
endpoint/admission and investigate before raising limits. Review provider usage,
errors and request duration during early tests. Do not log sensitive payloads to
diagnose them. Free allowances are account-wide and can be consumed by other
projects; a four-room cap alone does not promise zero cost.

The local suite covers the portable authority, including room exhaustion and
expiry, ownership, idempotency, filtered state, input/rate limits, catch-up and
restart semantics. It does not emulate Cloudflare's billing, SQLite runtime,
eviction behavior or network. A live deployment check and later platform-runtime
tests are distinct acceptance evidence.

## Primary platform documentation

- [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
  explains eviction, hibernation and memory loss.
- [Durable Object SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
  documents synchronous SQL and storage cursors.
- [Durable Object stubs and requests](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/)
  documents deterministic identities and RPC.
- [Workers upload API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/)
  is the deployment metadata and multipart source of truth.
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
  and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
  describe current plan allowances and billing; recheck before making cost claims.
- [Testing Durable Objects](https://developers.cloudflare.com/durable-objects/examples/testing-with-durable-objects/)
  describes platform-runtime tests beyond this portable Node suite.
