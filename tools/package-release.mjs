// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8' }).trim();
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const release = JSON.parse(readFileSync(resolve(root, 'releases/current.json'), 'utf8'));
if (!/^0\.\d+\.\d+-prealpha\.\d+$/.test(pkg.version)) throw new Error('This pipeline only publishes pre-alpha versions.');
if (release.tag !== `v${pkg.version}` || release.prerelease !== true) throw new Error('Release and package versions must agree and stay pre-release.');
if (release.notes !== `releases/${release.tag}.md`) throw new Error('Release notes must match the version.');
readFileSync(resolve(root, release.notes));
if (process.argv.includes('--validate')) {
  console.log(`Release metadata valid for ${release.tag}.`);
  process.exit(0);
}
if (run('git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('Package a clean committed tree.');
const commit = run('git', ['rev-parse', 'HEAD']);
const tree = run('git', ['rev-parse', 'HEAD^{tree}']);
const committedRelease = JSON.parse(run('git', ['show', 'HEAD:releases/current.json']));
if (JSON.stringify(committedRelease) !== JSON.stringify(release)) throw new Error('Release manifest must be committed.');
const files = run('git', ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
for (const required of ['LICENSE', 'NOTICE', 'README.md', 'package.json', 'public/app.mjs', 'public/agent-play.json', 'shared/sim.mjs', 'server/http.mjs', 'tools/agent-player.mjs', 'docs/AGENT-PLAY.md', 'docs/BACKLOG.json']) {
  if (!files.includes(required)) throw new Error(`Missing release file: ${required}`);
}
if (files.some(p => /(^|\/)(\.env(?:\..*)?|node_modules|dist|\.tmp)(\/|$)/.test(p))) throw new Error('Unexpected generated or environment content in source tree.');
const output = resolve(root, '.tmp/release');
mkdirSync(output, { recursive: true });
const base = `rts-256-${release.tag}`;
const assets = [];
for (const [format, suffix] of [['tar.gz', 'tar.gz'], ['zip', 'zip']]) {
  const name = `${base}.${suffix}`;
  run('git', ['archive', `--format=${format}`, `--prefix=${base}/`, `--output=${resolve(output, name)}`, commit]);
  const bytes = readFileSync(resolve(output, name));
  assets.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
const manifest = {
  schemaVersion: 1, version: pkg.version, tag: release.tag, commit, tree,
  sourceFiles: files.length, license: pkg.license,
  publicGameUrl: 'https://rts-256-prealpha.johnsonjjalen.workers.dev',
  implementedSeatsPerMatch: 2, independentHumanCapacityVerified: 0,
  participantKinds: ['human', 'agent'], browserAllowsAgentsByDefault: true,
  privateInvitesAndPublicMatchmaking: true,
  assets,
};
writeFileSync(resolve(output, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
const manifestBytes = readFileSync(resolve(output, 'release-manifest.json'));
const checksums = [...assets, { name: 'release-manifest.json', sha256: createHash('sha256').update(manifestBytes).digest('hex') }];
writeFileSync(resolve(output, 'SHA256SUMS'), checksums.map(a => `${a.sha256}  ${a.name}`).join('\n') + '\n');
console.log(JSON.stringify(manifest, null, 2));
