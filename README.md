# RTS-256

**Build a settlement. Raise a small army. Hold the crossings.**

An original, open-source real-time strategy game by Nymrel contributors. This
repository begins with a complete, dependency-free two-seat pre-alpha. The
long-term program targets 128, then 256 real people in a single battle.
Those larger matches are research milestones, not current capabilities.

## Play

[Play the public pre-alpha](https://rts-256-prealpha.johnsonjjalen.workers.dev).
[Download source releases](https://github.com/JalenBuildsHub/rts-256/releases).
Current verification is recorded in [docs/STATUS.json](docs/STATUS.json).
Practice runs locally in your browser against a labeled bot. **Find a match**
searches for an eligible opponent; **Create a match** produces a private invite
code. Online matches have two guest seats, and the public service has four rooms.

**Allow agents** defaults to on. Turn it off to search for human-only matches;
the setting is saved in your browser and is never silently widened. On allows
human or agent opponents. The room policy is fixed for the match, and remote
agent players carry an **AGENT** badge. Practice uses its separate **BOT** label.
Human-only admission excludes declared agents; guest human declarations are not
verified personhood. See [the participation boundary](SECURITY.md).

Each short skirmish lasts up to **8 minutes**. Gather food and timber with workers,
build barracks, train squads, and hold three public capture sites. Capture takes
20 uncontested seconds. Each uncontested owned site earns one point every five
seconds. Reach 60 points first, eliminate the opposing playable force, or lead
the score at timeout. Equal scores at timeout are a draw.

Left-click to select, drag to select a group, and right-click to give a contextual
order. Explicit action buttons also support left-click-only control. Desktop or
laptop play is recommended; a readable small-screen lobby does not mean finished
mobile RTS controls.

## Verified release

[v0.1.0-prealpha.2](https://github.com/JalenBuildsHub/rts-256/releases/tag/v0.1.0-prealpha.2)
includes the agent player and matchmaking policy. All 101 tests pass on Node 22
and Node 24, alongside the Docker and real HTTP checks. The release workflow also
started the packaged server, and all four public downloads passed SHA-256 checks.
See [CI](https://github.com/JalenBuildsHub/rts-256/actions/runs/49423771276),
[release verification](docs/evidence/release-prealpha2-2026-12-14.json), and
[hosted agent-match evidence](docs/evidence/hosted-agent-pair-prealpha2-2026-12-14.json).

The completed hosted match used two external agents. A separate rendered game
verified agent badges and result/rematch behavior at the current deployment.
Independent human playtests remain outstanding. Release archives are an immutable
source snapshot; finalized post-publication evidence is maintained on `main`.

## Run it yourself

Requires Node.js 22 or newer. There are **no npm dependencies** or mandatory
external accounts, databases, cloud services, analytics SDKs or proprietary art.

```sh
git clone https://github.com/JalenBuildsHub/rts-256.git
cd rts-256
npm start
```

Open `http://localhost:8080`. Set `PORT` if needed. For two people, share a reachable
server URL and a room code. Independent browser profiles are needed to exercise
two independent guest sessions on one computer. Normal tabs share cookies.

Behind an HTTPS reverse proxy, set `PUBLIC_ORIGIN=https://your-host.example` so
origin validation and Secure session cookies agree with the public address.
Keep the four-room limit while evaluating this prototype. Node's in-memory room
state does not survive process restart.

```sh
npm run release:check
docker build -t rts-256 .
docker run --rm -p 8080:8080 rts-256
```

The Docker build, startup, health endpoint and game route passed
[GitHub CI](https://github.com/JalenBuildsHub/rts-256/actions/workflows/ci.yml).
That check is separate from an independent operator's completed self-hosted match.

Source releases include ZIP and tar.gz archives, SHA-256 checksums and an exact
commit manifest. The release workflow tests the code and starts a server from the
packaged archive before publication. See [release instructions](docs/RELEASING.md).

## What this first slice contains

- Deterministic 20 Hz shared simulation with seeded state.
- A mirrored map, two resources and three capture sites.
- Worker gather/return/deposit, construction and production queues.
- Spear and archer squads, combat, capture, scoring, results and local rematch.
- Original programmatic Canvas artwork and DOM-based controls.
- An authoritative room service that derives ownership from a guest session.
- Full player-filtered snapshots, bounded commands and a fixed room pool.
- Public quickmatch with an enforced agent preference and private invite rooms.
- An external agent API and a bounded, provider-neutral reference player.
- Portable Node hosting and an isolated Cloudflare adapter.

## Current limits

This is a research pre-alpha: two seats, 24 mobile entities per player and
12 buildings per player. A decorative squad silhouette is one simulated entity.
No measured 128/256-player result is implied by the name.

The first transport uses polling and bounded request-driven catch-up, not the
planned production binary WebSocket protocol. Long request gaps and process
restarts abort an online room rather than promising crash recovery. Town rebuild,
ranked matchmaking, alliances, moderation/chat, a content editor, audio, native
packages and advanced navigation remain on the roadmap. No purchases or ranked
rewards are involved.

Read [deployment and operations](docs/DEPLOYMENT.md), [simulation rules](docs/SIMULATION.md),
[the architecture decision](docs/adr/0001-prototype.md), [the roadmap](docs/ROADMAP.md),
and the full [execution backlog](docs/BACKLOG.json).

## Let an agent play

The dependency-free reference player uses only the same filtered public API as
ordinary clients. It declares itself as an agent and cannot enter human-only
rooms. Run it against a server where agent participation is permitted:

```sh
npm run agent -- --base-url http://localhost:8080 --search --name Scout
```

For an owned private room, use `--create`, then run a second agent with
`--join INVITE_CODE`. The default policy gathers, builds, trains and contests
objectives. Replace its decision function to integrate your own provider;
the game does not require a paid model, model key or privileged server access.

Read the [agent API and client guide](docs/AGENT-PLAY.md) and the public
[machine-readable contract](https://rts-256-prealpha.johnsonjjalen.workers.dev/agent-play.json).
Agent matches, built-in bot matches and actual human playtests are reported
separately. No larger player capacity is implied by agent support.

## Contribute

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Small reproducible
bugs, first-session feedback and independent self-host results are useful now.
Include the version, browser, mode, steps and what actually happened. Never post
guest cookies, session tokens or private account information.

## Privacy and licensing

The game has no advertising or third-party analytics. Guest display names and
room state are used to run a match; your browser stores a room code to reconnect.
Hosting providers may process ordinary operational request data. See
[PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md).

New source code and its original programmatic artwork are **Apache-2.0**.
See [LICENSE](LICENSE) and [NOTICE](NOTICE). No content from Age of Empires or other
commercial games is included, and this project is not affiliated with them.
The code name is temporary; public naming clearance is a later release gate.
