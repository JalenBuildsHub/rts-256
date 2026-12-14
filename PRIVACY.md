# Pre-alpha privacy

The game does not require an account, email address or payment information.
Choose a non-sensitive guest display name. Room codes are for invitations, not
strong identity or private communications.

Online matches use a guest session cookie to associate requests with the same
seat. The cookie is HttpOnly and SameSite; HTTPS hosting uses Secure. The browser
stores the room code for reconnect. Local practice is computed on your device.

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
