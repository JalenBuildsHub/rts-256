# Source and asset provenance

Reviewed for the first pre-alpha on2026-12-14.

| Item | Origin | License / treatment |
| --- | --- | --- |
| Game simulation, server, client and tests | New project source, assisted implementation reviewed through tests and live checks | Apache-2.0 |
| Canvas map, settlement, units, icons and embedded SVG | Original programmatic geometry in public/app.mjs and public/index.html | Apache-2.0 as source |
| Styles and system font stack | New CSS; installed fonts supplied by the player's operating system | No font files redistributed |
| Apache license text | Standard Apache2.0 license text | Kept verbatim in LICENSE |
| Node runtime | External prerequisite; not included in source release | Host obtains the official runtime and its notices |
| Cloudflare Durable Objects | Optional hosted adapter; platform import, no vendored SDK | Optional provider, not required for Node self-hosting |
| GitHub Actions checkout/setup-node | Official GitHub actions invoked by CI | CI tooling, no code copied into game |
| npm dependencies | None | Lockfile records an empty dependency graph |
| Third-party game art/code/audio/maps | None | Do not add without an explicit compatible rights record |

The current slice has no recorded audio, stock images, remote fonts, art bundles
or proprietary game assets. Future assets must record author, source URL, exact
revision/file hash, license and required attribution before being merged.

RTS-256 is a working code name. This document is not a trademark clearance.
