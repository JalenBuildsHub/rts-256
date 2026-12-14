# Contributing

Start with an issue explaining the player problem, reproduction and expected
behavior. For larger changes, agree on the simulation/protocol decision first.
Keep patches small and include evidence appropriate to the change.

## Development

Use Node 22+ and run `npm run release:check`. Start with `npm start`. No dependency
installation is required. Test simulation correctness in the pure core; test
session authority through the room API; verify player experience in a real
browser. Clearly distinguish automated tests from human playtests.

Keep all gameplay costs, caps and timing in the shared rules. Clients submit
intentions, never balances or final outcomes. Do not weaken fog, ownership,
sequence, origin or body-size checks to make a test pass. Do not add per-tick
database calls or unbounded room creation.

## Rights and provenance

Submit only code and assets you have the right to contribute under Apache-2.0.
New generated or assisted work still needs human review and an origin record.
Do not copy another RTS's source, maps, unit names, music, icons or visual assets.
Declare every new dependency and its license. This prototype has none.

## Evidence

Attach the exact revision, commands, summary results and meaningful limitations.
Performance reports need seed, scenario, hardware/runtime, participant type,
entity counts, duration and percentiles. A bot benchmark is not a human event.

Be respectful. No harassment, cheating services, personal information, threats
or targeted abuse in issues, patches or playtests. There is no game chat yet.

Before handoff, update the issue and docs/STATUS.json with the completed step,
evidence, remaining blocker and next concrete action. Do not silently broaden
a two-seat claim into a large-match capability.
