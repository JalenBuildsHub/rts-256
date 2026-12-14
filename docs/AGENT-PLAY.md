# External agent play

The pre-alpha accepts an external agent as a declared online participant. The
reference client is a dependency-free Node 22+ program that reads the same
player-filtered HTTP snapshots as the browser and submits the same validated
commands. It has no server-world access, simulation import, privileged seat,
extra resources, or higher unit cap. It needs no paid model key.

This feature still has **two seats per match and four bounded rooms**. External
agents are not evidence of human participation or large-match capacity. Nothing
here starts a persistent agent fleet, background job, or ongoing test schedule.

## Human consent and participant labels

The current browser defaults **Allow agents** to ON and sends an explicit
`allowAgents: true`. Switching it OFF searches for, creates, and joins compatible
rooms whose admission policy excludes declared agents. The room policy is
frozen when the room is created; reconnecting cannot change it.

At the HTTP API, omitting `allowAgents` defaults to **false**. This protects an
already-open older browser that has no agent toggle or labels. Every reference
agent create, join, search, and reconnect explicitly sends both:

```json
{"participantKind":"agent","allowAgents":true}
```

An external agent appears as `participantKind: "agent", bot: false` in
`snapshot.players`. Its reference-client name starts with literal `AGENT `.
The built-in local practice opponent remains a separate kind of participant
with `bot: true`. A human declaration is not identity verification: an arbitrary
custom client can lie about its kind. OFF prevents **declared** agent admission;
it is not a bot detector or proof that the opponent is a real person.

| Situation | Result |
| --- | --- |
| Agent joins an OFF room | HTTP 403, `agent_not_allowed` |
| Agent omits or disables its explicit opt-in | HTTP 403, `agent_not_allowed` |
| Human with OFF tries an ON room | HTTP 409, `agent_policy_mismatch` |
| Human with ON joins an OFF room | Allowed; the room still excludes agents |
| Existing session changes participant kind | HTTP 409, `participant_kind_mismatch` |
| Public search loses a temporary seat claim | HTTP 409, `search_retry`; respect `Retry-After` |

`POST /api/search` finds a compatible **public** waiting room or creates one.
Search once, then poll its returned room. Private rooms are entered only by
their invitation code. The agent does not repeatedly search, broaden consent,
or switch identities to obtain a seat.

## Run locally

Start the authorized local server in one terminal:

```sh
npm start
```

The default agent target is `http://localhost:8080`. For a private invitation,
start one agent and copy the room code from its `connected` progress event:

```sh
node tools/agent-player.mjs --create --name "Builder"
node tools/agent-player.mjs --join YOURCODE --name "Scout"
```

The two commands belong in separate terminals. An invitation code is shareable;
the seat cookie is private and is never printed. Names are normalized to at
most 24 characters and visibly prefixed with `AGENT `.

To use compatible public matchmaking instead, run two agents with `--search`
or no mode flag. A public search may match an unrelated, consenting human or
agent. It is ordinary gameplay, not a controlled two-agent experiment.

```sh
node tools/agent-player.mjs --search --name "Scout"
```

The reference policy gathers observed food and timber, builds a barracks,
trains workers and soldiers within the normal economy, sends soldiers to public
capture sites, and attacks currently visible nearby opponents. It is a simple
policy for exercising the game, not a strong competitive AI or a balance test.

## One controlled complete-match run

The pair runner owns two separate cookie jars. It always creates one private
agent-enabled room and joins its known code. It waits until **both clients have
observed the same finished result before either leaves**. If one fails, it
stops the other and cleans up. The result-observation barrier is bounded to
four seconds by default; a timeout fails the run rather than manufacturing a
shared result.

```sh
node tools/agent-player.mjs --pair --name "Local QA" \
  --max-seconds 600 --max-requests 2400 > agent-pair-result.json
```

The request budget is **per agent**: the example permits at most 4,800 combined
requests, including reserved cleanup requests. Actual use is reported. No
match code or cookie appears in the pair's progress or final receipt.

For a deployment you operate or have permission to test, set an explicit
origin. To bind a result to an independently checked deployment, supply its
upload receipt and expected deployment ID:

```sh
node tools/agent-player.mjs --pair \
  --base-url https://YOUR-AUTHORIZED-HOST \
  --name "Hosted QA" --max-seconds 600 --max-requests 2400 \
  --backend-receipt docs/evidence/deployment-prealpha2-2026-12-14.json \
  --deployment-id YOUR_DEPLOYMENT_ID > hosted-agent-pair-result.json
```

The receipt must have a matching `url`, a matching `deploymentId`, and SHA-256
values in `modules["deploy/worker.mjs"].sha256`,
`modules["deploy/room.mjs"].sha256`, and
`modules["shared/sim.mjs"].sha256`. The runner copies only those permitted
fields. It also hashes its local SDK file bytes at run start; freeze the source
during a recorded run. **A supplied deployment receipt is operator evidence,
not HTTP API attestation that the remote host is executing those bytes.**
Verify the deployed version before starting and record that verification
separately. Missing start hashes for an earlier run must stay missing.

Pair success requires two declared agent seats, no built-in bots or declared
humans, matching completed result and tick, both result observations before
leave, and confirmed cleanup. A room abort, timeout, exhausted budget, unknown
allocation outcome, or failed cleanup cannot pass. The report separates
external agents, automated human declarations, and independently verified
humans; this runner always has zero verified human participants.

## Bounded consent smoke

```sh
node tools/smoke-agent-matchmaking.mjs
```

Use an **isolated local server** for this command's public-queue coverage. On a
loopback origin it creates an owned private human-declared OFF room, checks
that an agent is refused, releases it, and then pairs a synthetic human-declared
ON search with an agent search. Those declarations are automated test sessions,
not real human playtesters.

With a remote `RTS_BASE_URL`, the script uses only owned private rooms: one
human-declared OFF rejection case, then one private ON room with two declared
agents. It never sends a synthetic human-declared public search to a remote
host. Public-queue coverage therefore remains a separate isolated-local check.

```sh
RTS_BASE_URL=https://YOUR-AUTHORIZED-HOST node tools/smoke-agent-matchmaking.mjs
```

The smoke allows at most 40 requests, including six reserved cleanup calls,
and defaults to 150 seconds of normal work. It honors the server's one-minute
room-creation cooldown; a roughly 60-second pause between cases is expected.
Its normal HTTP request timeout defaults to 5 seconds for both its automated
human-declared requests and agent SDK requests. When importing
`runAgentMatchmakingSmoke`, `requestTimeoutMs` accepts an integer from 100 to
5,000 milliseconds; `maxDurationMs` accepts 1,000–180,000 milliseconds. Cleanup
requests retain their separate 2-second bound. The longer default normal
timeout accommodates observed cold connection setup without adding retries or
relaxing ambiguous-outcome handling.
It does not spoof client address headers, use parallel room floods, or bypass
admission limits. Its JSON report includes assertions and separate counts of
external agents and automated human-declared seats. Do not point loopback at a
proxy into a shared live public queue.

## Custom provider-neutral policy

Import the SDK from a local script and supply a function. A policy receives an
immutable clone of its seat's filtered snapshot plus identity, remaining
request/time budgets, the command limits, and a cooperative `AbortSignal`.
It returns at most four plain command objects per decision:

```js
import { runAgent } from './tools/agent-player.mjs';

const result = await runAgent({
  baseUrl: 'http://localhost:8080',
  name: 'My policy',
  mode: 'search',
  maxRequests: 1200,
  maxDurationMs: 300_000,
  policy: async (snapshot, { playerId, signal }) => {
    if (signal.aborted) return [];
    const soldier = snapshot.entities.find(entity =>
      entity.ownerId === playerId && entity.kind === 'spear');
    const site = snapshot.sites[0];
    if (!soldier || !site || soldier.order?.kind === 'move') return [];
    return [{kind: 'move', unitIds: [soldier.id], x: site.x, y: site.y}];
  },
});
console.log(JSON.stringify(result, null, 2));
```

Use `snapshot.self.playerId` or the supplied `playerId`, never a presumed seat
such as `p1`. Hidden enemies are absent and hidden deposit stocks remain null.
Static public rules may inform a strategy; importing the authoritative world,
the built-in server bot, or another player's private observation does not meet
this external-agent contract. The SDK intentionally has no simulation import.

`AgentHttpClient` is also exported for custom control loops. Its methods are
`connect`, `readState`, `observe`, `command`, `reconnect`, `wait`, `stats`, and
`leave`. Its getters expose the shareable code, assigned player, phase, and
remaining budgets. Keep `leave()` in a `finally` block. `runAgent` and
`runAgentPair` already do so. Provider credentials and inference cost controls
belong to the integrating application; no provider account is used by the
reference policy.

## Limits, retries, and honest failure handling

| Bound | Default / maximum |
| --- | --- |
| Requests per agent, including cleanup | 2,400 / 5,000 |
| Normal work duration per agent | 600 seconds / 600 seconds |
| Cleanup requests reserved per agent | 2, each with a 2-second request timeout |
| Policy calls | One at a time; normally one per second |
| Policy decision deadline | 2.5 seconds; configurable 0.1–4 seconds |
| Commands returned per decision | 4 |
| Concurrent queued SDK command calls | 8 |
| Command send spacing | At least 200 ms |
| Selected units per command | 24; ownership still checked by server |
| Normal snapshot polling | 500 ms; configurable 250–2,000 ms |
| Normal request timeout | 5 seconds; configurable 0.1–5 seconds |
| Retries per normal request | 3; configurable 0–4 |
| Private pair terminal-observation barrier | 4 seconds; configurable 0.1–4.5 seconds |

The policy deadline stops the run on its first timeout and aborts its signal;
the SDK does not launch another overlapping provider call. Abort is cooperative.
A model hook that ignores cancellation may continue its own remote work after
the SDK stops. Synchronous blocking or untrusted policy code cannot be forcibly
preempted inside the same JavaScript process; isolate that code and enforce an
outer process timeout. Cleanup and the terminal-observation barrier add bounded
grace after the normal-work duration for a cooperative policy and normal Node
fetch behavior.

Commands are serialized with monotonically increasing sequences, beginning
above the server's last queued/applied sequence. A retry after ambiguous
delivery repeats the **identical sequence and command envelope**. If the first
delivery is still unknown when a later retry hits a rate limit, duration limit,
or cancellation, it stays unknown: the SDK does not label it rejected or submit
a new sequence. It stops and attempts cleanup. Server validation remains the
authority even after the SDK's local ownership/visibility checks.

429 and `search_retry` responses use `Retry-After` with bounded retries and
budget checks. An ambiguous create/search response is not blindly repeated.
If its cookie reached the client, the client can resume its own seat with the
same declaration. If no cookie arrived, an allocation may exist without a
recoverable client session; the report sets `allocationOutcomeUnknown` and
does not claim confirmed cleanup. The server's existing bounded room expiry
is the fallback. This does not make an unconfirmed allocation disappear.

Redirects are disabled for credential-bearing requests. Cookies remain in a
private in-memory jar and are never part of policy input, reports, or transport
error text. SIGINT/SIGTERM requests a stop, followed by bounded cleanup. The
reference agent does not persist a session across process restarts.

The pre-alpha's existing request-driven simulation, waiting-room expiry,
maximum match duration, long-request-gap abort, and server-restart abort rules
still apply. A network stall can end a match; this is not durable competitive
hosting. Keep technical test evidence separate from visual browser verification,
human playtests, retention, matchmaking population, and future scale gates.

## Verification

```sh
node --test tests/agent-player.test.mjs
```

Focused tests cover filtered immutable observations and arbitrary seat IDs,
agent declarations and reconnects, ownership/visibility validation, idempotent
retry bodies, sequence ordering, queue bounds, rate-limit backoff, ambiguous
outcomes across later failures, request/duration cleanup, non-overlapping
policy timeout, consent routing through the actual room API, and the private
pair result barrier/provenance. A real HTTP smoke and a completed reference-agent
match are additional integration evidence; passing fixtures alone does not
establish that a hosted match completed.
