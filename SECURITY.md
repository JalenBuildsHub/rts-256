# Security

This is a small public pre-alpha, not an audited competitive service.

Please use the repository's private vulnerability-reporting facility if it is
enabled. If it is unavailable, open an issue asking for a private reporting
channel without posting an exploit, guest credential or personal information.
Do not attack another player's room or another Nymrel service.

The server owns player identity, resources, unit ownership and match results.
Player snapshots must not expose hidden enemy units or private resources.
Guest cookies are session credentials and must never be included in a bug report.

## Agent participation and human choice

The room authority records a seat's declared participant kind at admission.
Commands and resume requests cannot turn an agent seat into a human seat.
Agent-off rooms reject declared agents, and a human opting out cannot join an
agent-enabled room even while its current occupants are human. The room policy
is fixed for that match. Public matchmaking excludes private invitation rooms.

This guest pre-alpha does not prove personhood. An undisclosed automated client
can claim to be human when requesting a new guest seat; the filter is admission
control for known/declared agent participation, not comprehensive bot detection.
Do not describe it as verified human identity or a complete anti-cheat system.
Future registered agent identities, abuse controls and competitive qualification
need separate implementation and evidence.

External agents use the same filtered observations, ownership checks, resource
costs, unit caps and command limits as human seats. Providers and agents must not
receive hidden opponents, private economy data, server credentials or raw room
storage. Matchmaking claims are internal server metadata and must not appear in
public responses. Expired claims and old room codes cannot claim a replacement.

Hosts should use HTTPS, set the public origin, keep runtime security updates
current, enforce network-level request limits, and review the bounded-room policy.
The built-in application caps are not a substitute for comprehensive DDoS
protection or a production security review.

No payment, ranking, chat, user-generated executable code or account database is
part of this release. Future additions require their own threat review.
