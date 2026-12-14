# Publishing a pre-alpha

The dedicated release workflow publishes a pre-release when a maintainer changes
`releases/current.json` on `main`, or explicitly runs the workflow on that branch.
It never runs with write permission on pull-request code. The release job has
repository-content write permission because GitHub needs it to create a tag and
release; checkout does not persist credentials. No personal access token is used.

1. Finish code review and update `docs/STATUS.json` with actual evidence and limits.
2. Set the same `0.x.y-prealpha.z` version in `package.json`, `package-lock.json`
   and the release manifest. Write versioned Markdown release notes.
3. Run `npm run release:check`, `node tools/smoke-http.mjs` and
   `node tools/package-release.mjs --validate`. Keep hosted and browser checks
   separate; these commands do not establish deployment or human capacity.
4. Commit the reviewed changes and release manifest. The workflow reruns the
   release checks, archives the exact committed tree, verifies checksums and
   starts the server from the extracted package.
5. Publication creates one pre-release tag at the workflow's exact commit with
   source ZIP/tar.gz archives, `SHA256SUMS` and `release-manifest.json`.
6. Inspect the completed workflow and public release. Download and verify the
   archives before reporting distribution as complete. Record the release URL
   and workflow result in the status checkpoint.

`tools/package-release.mjs` requires a clean Git checkout. The published source
archives include the complete application and tests, but intentionally omit Git
history, credentials and generated deployment payloads. End users can run the
game with `npm start` without Git, account creation or package installation.

This pipeline accepts pre-alpha versions only. Stable release policy, native
signing and store review remain later gates. Checksums identify exact bytes; they
are not a substitute for signed provenance attestations.

If publication fails after a partial write, inspect the release before taking
action. The publisher does not delete releases, move tags or overwrite assets.
An existing release is retained only when its recorded target, actual Git tag,
and all four uploaded asset digests agree. Annotated tags are resolved to their
commit. The publisher also looks for an unfinished draft before creating a
release. Missing assets, a draft, or a different target stop for inspection.
Code/hosting deployments are separate; publishing an archive does not deploy
the Cloudflare Worker or assert its current health.

Reference: [GitHub CLI release creation](https://cli.github.com/manual/gh_release_create)
and [workflow permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions).
