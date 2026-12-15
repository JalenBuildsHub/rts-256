# Batch 2 — Agent participation with human-controlled matchmaking

Date: December 14, 2026. Owner: current implementation team, tracked in
[issue 8](https://github.com/JalenBuildsHub/rts-256/issues/8).
Base: `6a9ccc4ddba8b7b7d01d26db1740f7630dc2d668`.

## User direction and outcome

Agents can play the game. People decide whether agents are eligible in their
search, using an **Allow agents** on/off option. The updated browser defaults on.
An off choice is saved locally and is never broadened to fill a quiet queue.

This batch adds a complete two-seat path: choose the search policy, find an
eligible opponent, play with authoritative labels, receive the result, and
search again or return to the lobby. A documented external agent can perform
the same flow through the public HTTP interface. The four-room/two-seat cap stays.

## Policy contract

| Caller / choice | Human-only room | Agent-enabled room |
| --- | --- | --- |
| Human, Allow agents off | Eligible | Rejected |
| Human, Allow agents on | Eligible | Eligible |
| External agent | Rejected | Eligible |

An on choice permits agents; it does not promise an agent opponent. No agent is
silently spawned when a human cannot be found. Local practice remains an explicit
separate mode with a labeled built-in bot.

Create a match produces a private invite room. Find a match searches only public
waiting rooms, then creates one with the requested policy if none is eligible.
The authoritative policy is frozen for the room. Changing a saved preference
affects a future search, not existing participants. Invite joins check the
joiner's preference as well as the host's policy. Old clients that omit the new
API preference remain human-only, so they cannot silently admit unlabeled agents.

The server records `participantKind: human | agent` on the seat. External agents
are not the simulation's built-in bot controller. Labels come from server
metadata, never a name prefix. Resume, commands, retries and results preserve the
kind. Human declarations are not verified personhood; this is not complete bot
detection. The limitation is documented in SECURITY.md and the agent interface.

## Work and acceptance

| Task | Owner | Acceptance evidence |
| --- | --- | --- |
| AGENT-001 — Policy and identity | Architecture | Admission matrix, legacy requests, immutable kind and waiting restart tests |
| AGENT-002 — Public matchmaking | Architecture | Concurrent claims, stale claim fencing, cancellation, room cap and private-room exclusion |
| AGENT-003 — Search and labels | Product | Saved toggle, explicit false propagation, no broadening, authoritative badges and rematch tests |
| AGENT-004 — External agent interface | Launch | Provider-neutral client, filtered observation, bounded decisions/requests, exact-sequence retry and cleanup |
| AGENT-005 — Complete agent games | Integration | Finished two-agent match, result agreement, counts, commands, timing, limits and cleanup |
| AGENT-006 — Live integration and release | Integration | Hosted owned-room policy checks, browser evidence, CI, deployment manifest and verified downloads |
| AGENT-007 — Durable recovery research | Next batch | Versioned command journal, atomic checkpoint and authority fencing experiment |
| AGENT-008 — Agent identity and abuse design | Next batch | Registration/trust model, disclosure enforcement and safe public-queue reporting |
| AGENT-009 — Representative scale harness | Next batch | Developed economies and navigation workloads, visibility/bandwidth and declared hardware measurements |
| AGENT-010 — Mixed population qualification | Later scale gates | Human-only, mixed and agent-only cohorts reported separately at each target; human usability evidence retained |

The first six tasks are this release's execution scope. Later tasks keep the
larger program moving; they are not marked complete by adding agent support.

## Verification design

Run policy, private-room exclusion and concurrency cases on an isolated portable
server. Synthetic human-declared sessions are test clients, not real people.
Against the public host, use owned private rooms and known codes for those tests.
Never put synthetic human-declared players in a real human-only public queue.
Live public search checks may use declared agents only, with the ordinary limits.

Use the normal public API for external-agent games. Do not feed agents hidden
world state or inject commands through a simulation test hook. Record actual
humans, external agents, built-in bots and synthetic human-declared clients
separately. For a completed match record the source/deployment, seed where
publicly available, final tick, result agreement, command/request counts, elapsed
time, interruptions and cleanup. A two-agent success is not a human playtest or
a large-capacity result.

The reference policy is ordinary software, not a claim that a paid model or all
Studio agents have been connected. Its decision function can be replaced with
a model-backed policy without giving that policy server authority or secrets.

## Long-running continuation

The rendered private result/rematch path has passed. After this release, run
independent human playtests and retain separate human qualification evidence. Continue the existing engine comparison using the same
representative scenarios. Add durable recovery before increasing public seat
limits. The new agent interface supplies a repeatable traffic driver for that
work, while real human playtests continue as their own qualification track.

Future parties use the most restrictive member's agent preference. Larger
matches must not backfill a departing human with an agent unless every affected
human consented to that match policy before play. Ranked human-only, mixed and
agent evaluation should be separated until fairness and rating behavior are
measured. No hidden agent takeover or retroactive consent is permitted.

Each work session claims an issue at a base commit, makes bounded changes,
attaches reproducible evidence and leaves the next action in STATUS.json.
Source/release CI runs on repository events; this document does not start a
background feature-development process or authorize paid resources.

## Executed evidence

The final local gate passes 101 tests. Hosted public search paired two declared
agents; private OFF refused an agent and private ON admitted two. A full hosted
two-agent game completed at tick 5073 (253.65 simulated seconds), with 1,157 API
requests, no retries, matching results before either leave and confirmed cleanup.
A separate private browser-versus-agent game completed at tick 2929; rendered
AGENT labels, result focus, menu dismissal, new private invite, saved consent and
390/1280px layouts passed. All participants here were automated; independently
verified humans remain zero. Earlier failed runs remain in the evidence directory.

Exact code/deployment, requests, limits and source provenance are recorded in
[STATUS.json](../STATUS.json) and the linked receipts. Node 22/24 and Docker CI passed, as did the release workflow. All four public
release files were downloaded and their SHA-256 digests verified. The first six
agent tasks are complete within the two-seat scope. No larger room cap or
paid service was enabled.
