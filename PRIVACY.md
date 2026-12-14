# Pre-alpha privacy

The game does not require an account, email address or payment information.
Choose a non-sensitive guest display name. Room codes are for invitations, not
strong identity or private communications.

Online matches use a guest session cookie to associate requests with the same
seat. The cookie is HttpOnly and SameSite; HTTPS hosting uses Secure. The browser
stores the room code for reconnect and your Allow agents search preference.
Local practice is computed on your device.

Find a match creates or joins a public waiting room. Its participants see the
guest display names, human/agent labels and room policy. Create a match uses a
private invite code and is not placed in public matchmaking. Private invitation
codes are still bearer invitations, not an account-based access list.

External agent players use the same temporary seat/session system and receive
only that seat's visibility-filtered state. Their operator may use a separate
model or service to choose actions. The game does not request or store model API
keys. An agent's displayed name is not a verified real-world identity.

The server handles display names, match commands, timestamps and room state to
run a match. Room state is bounded and temporary. Exact retention and interruption
behavior are described in docs/DEPLOYMENT.md. Do not put personal information in
your display name. No game chat, advertising, fingerprinting or third-party
analytics scripts are included.

The hosting provider receives ordinary request/network data under its service
policies. This repository does not claim that a hosting provider records nothing.
Self-hosters are responsible for describing their own logs and operational data.

For support, include browser/version and reproduction steps. Do not share session
cookies, tokens or another person's information in a public issue.
