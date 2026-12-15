# Execution roadmap

The intended outcome is an independently hostable open-source settlement and
alliance RTS with **128, then 256 real humans in one match**. The current playable
slice is the first implementation checkpoint. It does not close the program.

## Gates

| Gate | Concrete outcome | Evidence required |
| --- | --- | --- |
| G0 — Foundation | Compare viable engines; confirm original rights, owners and scope | Reproducible experiments, ADR and provenance |
| G1 — Complete local game | A new player gathers, builds, fights, scores, ends and rematches | Independent first-session playtest and gameplay invariants |
| G2 — Online 2–16 | Finished authoritative human matches with reconnect and protected fog | Live results, packet/latency tests and session ownership evidence |
| G3 — Public 16–32 alpha | Useful onboarding, original content, public source and independent hosting | Release, self-host run and a retained play cohort |
| G4 — Reliable 64 | Developed economies, coordination, moderation and recoverable service | Full-duration human events, crash/fencing drills |
| G5 — Proven 128 | Three qualifying 128-human same-match events | At least 15 minutes at target per event, complete match and attrition record |
| G6 — Distributed launch | Stable browser/native channels, support, rollback and cohort monitoring | Real installation/upgrade/rollback evidence |
| G7 — Proven 256 | Three qualifying 256-human same-match events | Performance, gameplay, rights, cost and operations gates |
| G8 — Maintain | Sustainable hosting, contributors and content | Ongoing reliability and contributor evidence |

Planning ranges are months, not promises: foundation/local slice in the opening
weeks, small alpha over the following months, measured128 around months8–12,
and256 around months12–18+ if the evidence supports it. Funding and the team
change these ranges. Quality gates take precedence over calendar dates.

## Agent participation track

The user has added human-controlled agent participation. The updated browser defaults
Allow agents to on; off keeps human-only admission. Track human-only, mixed and
agent-only population evidence separately. Existing human qualification requirements
remain open and are not satisfied by automated agent games. The current batch is
[agent participation and matchmaking](plans/0002-agent-play.md), tracked in issue #8.

## Next executable work

1. The public two-seat agent-enabled pre-alpha has passed complete automated
   matches, rendered result/rematch checks and verified source publication.
   Preserve this baseline while qualifying independent human sessions.
2. Run five observed first-session tests and record actual confusion, abandonment,
   performance and completion. Obtain feedback before adding more content.
3. Run independent Node and container self-host checks. Test two browser sessions,
   disconnect/resume, stale sequence, third-seat rejection and interrupted rooms.
4. Compare this spike with suitable existing open-source RTS engines and the
   proposed Rust/PixiJS stack on the same deterministic movement/combat scenarios.
5. Replace prototype polling where measurements justify it. Establish command
   journal, atomic snapshots, authority epochs, fencing and recovery semantics.
6. Add 4/8/16 seats only after benchmarks, usability and visibility tests pass.
7. Add companies, four alliances, team objectives, late-game coordination and
   safe spectator/replay views before making large-match claims.
8. Build repeatable synthetic and real-human event reporting at32/64/128/256.
9. Develop original art/audio/content pipelines, accessibility and native builds.
10. Expand distribution to appropriate stores/community channels only with a
    working release, rights review, support and a verified truthful store page.

## Research questions still open

- Can many independent economies remain readable and enjoyable in one battle?
- What unit/formation/navigation model meets the20Hz budget on declared hardware?
- Which engine provides the least total work while preserving open self-hosting?
- What information can allied players receive without leaking hidden opponents?
- How much time, bandwidth and host cost does a developed match actually consume?
- Can players return after disconnects without duplicate ownership or economies?
- Which content, team communication and victory rules retain first-time players?

## Evidence discipline

Record current facts in STATUS.json and release evidence. Every task has an owner,
acceptance condition and next action. Recheck public facts when they change.
Separate proposed targets, synthetic measurements, live automated clients and
real humans. A total of256 connections across many rooms is not a256-player match.

## Distribution sequence

Public source and a browser pre-alpha come first, followed by a small scheduled
playtest cohort, tested self-host bundles, a stable browser release, native builds,
and store/playtest channels. Prepare a trailer, screenshots, accessible instructions,
support route and known-limit page from actual builds. Paid promotion and paid
store enrollment require an agreed budget. No premium combat power is planned.
