# Security

This is a small public pre-alpha, not an audited competitive service.

Please use the repository's private vulnerability-reporting facility if it is
enabled. If it is unavailable, open an issue asking for a private reporting
channel without posting an exploit, guest credential or personal information.
Do not attack another player's room or another Nymrel service.

The server owns player identity, resources, unit ownership and match results.
Player snapshots must not expose hidden enemy units or private resources.
Guest cookies are session credentials and must never be included in a bug report.

Hosts should use HTTPS, set the public origin, keep runtime security updates
current, enforce network-level request limits, and review the bounded-room policy.
The built-in application caps are not a substitute for comprehensive DDoS
protection or a production security review.

No payment, ranking, chat, user-generated executable code or account database is
part of this release. Future additions require their own threat review.
