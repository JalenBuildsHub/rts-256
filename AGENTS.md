# Working on RTS-256

Read README.md, docs/STATUS.json, docs/ROADMAP.md and docs/adr/0001-prototype.md first.
Keep the pure simulation independent of browser, server, wall clock and I/O.
Preserve server-side ownership, funds, visibility, caps and sequence validation.
Run npm run release:check before publishing a release. Report live checks separately.

The full target is 128, then 256 real humans in one match. The present two-seat
pre-alpha does not complete that objective. Never equate bots, synthetic sockets,
entity counts, or total concurrent users across rooms with verified human capacity.

The user has also authorized agent players and human-controlled matchmaking.
The updated browser defaults Allow agents to on; an explicit off choice is never
silently widened. Preserve the room's policy through join, resume, retries and
results. Label external agents from authoritative participant metadata. Keep
external agents, built-in bots, automated human-declared tests and actual humans
separate in evidence. Missing policy in legacy API requests must remain human-only.
Do not use synthetic human-declared clients in live public human-only queues.

Work in small recoverable changes. Before work, record an owner and current base
commit in the relevant issue. After work, attach evidence, remaining risks and the
next concrete action. Keep docs/STATUS.json current; do not mark a gate complete
unless its acceptance evidence exists. Avoid competing changes to the same file.

Use original or compatibly licensed code and art with provenance. Current new
source and programmatic art use Apache-2.0. Do not copy third-party game content.
Do not store secrets, guest cookies, personal information, private studio records,
or other products' account details in this public repository.

Keep the hosted pre-alpha limited to four two-seat rooms, with bounded commands
and duration. Do not expand billing plans, buy domains, add paid products, send
campaign messages, or advertise large-match readiness without the appropriate
authorization and evidence. Routine implementation, tests, fixes and documented
pre-alpha updates are within the execution scope.
