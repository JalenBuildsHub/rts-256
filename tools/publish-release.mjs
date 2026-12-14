// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = JSON.parse(readFileSync(resolve(root, 'releases/current.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(resolve(root, '.tmp/release/release-manifest.json'), 'utf8'));
const repo = 'JalenBuildsHub/rts-256';
if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Publish only from the maintained main branch.');
if (manifest.commit !== process.env.GITHUB_SHA || manifest.tag !== release.tag || !release.prerelease) throw new Error('Refuse a source/tag mismatch or stable release.');
const gh = args => execFileSync('gh', args, { cwd: root, encoding: 'utf8' }).trim();
function optionalJson(endpoint) {
  const lookup = spawnSync('gh', ['api', endpoint], { cwd: root, encoding: 'utf8' });
  if (lookup.status === 0) return JSON.parse(lookup.stdout);
  if (lookup.stderr.includes('HTTP 404')) return null;
  throw new Error('GitHub lookup failed; no publication attempted.');
}
function tagCommit() {
  const ref = optionalJson(`repos/${repo}/git/ref/tags/${release.tag}`);
  if (!ref) return null;
  let object = ref.object;
  for (let depth = 0; depth < 8; depth++) {
    if (object?.type === 'commit' && /^[a-f0-9]{40}$/.test(object.sha)) return object.sha;
    if (object?.type !== 'tag' || !/^[a-f0-9]{40}$/.test(object.sha)) throw new Error('Release tag does not resolve to a commit.');
    object = JSON.parse(gh(['api', `repos/${repo}/git/tags/${object.sha}`])).object;
  }
  throw new Error('Release tag chain is unexpectedly deep; inspect it without changing it.');
}
const priorTag = tagCommit();
if (priorTag && priorTag !== manifest.commit) throw new Error('The existing tag points to different source; no release or tag changes attempted.');
const expected = [...manifest.assets.map(a => a.name), 'SHA256SUMS', 'release-manifest.json'].map(name => {
  const bytes = readFileSync(resolve(root, '.tmp/release', name));
  return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const endpoint = `repos/${repo}/releases/tags/${release.tag}`;
const existing = optionalJson(endpoint);
if (existing) {
  if (!existing.prerelease || existing.draft || existing.target_commitish !== manifest.commit) throw new Error('Existing release differs; inspect it without overwriting.');
  if (expected.some(asset => !existing.assets.some(a => a.name === asset.name))) throw new Error('Existing release is incomplete; inspect before repairing.');
  console.log(`Existing release retained: ${existing.html_url}`);
} else {
  // Create-with-assets uses a draft internally. A failed upload can leave that
  // draft invisible to the get-by-tag endpoint; inspect authenticated listings.
  const pages = JSON.parse(gh(['api', `repos/${repo}/releases?per_page=100`, '--paginate', '--slurp']));
  const partial = pages.flat().find(r => r.tag_name === release.tag);
  if (partial) {
    const missing = expected.filter(a => !partial.assets.some(p => p.name === a.name)).map(a => a.name);
    throw new Error(`Existing release ${partial.id} requires inspection: ${partial.html_url}; draft=${partial.draft}; missing=${missing.join(',') || 'none'}. No second creation attempted.`);
  }
  const paths = [...manifest.assets.map(a => resolve(root, '.tmp/release', a.name)), resolve(root, '.tmp/release/SHA256SUMS'), resolve(root, '.tmp/release/release-manifest.json')];
  // One create attempt only. A failed/uncertain write is inspected before a rerun.
  console.log(gh(['release', 'create', release.tag, ...paths, '--repo', repo, '--target', manifest.commit, '--prerelease', '--latest=false', '--title', release.title, '--notes-file', resolve(root, release.notes)]));
}
const published = JSON.parse(gh(['api', endpoint]));
if (!published.prerelease || published.draft || published.target_commitish !== manifest.commit) throw new Error('Published release verification failed.');
if (tagCommit() !== manifest.commit) throw new Error('Published Git tag does not point to the packaged commit.');
for (const asset of expected) {
  const remote = published.assets.find(a => a.name === asset.name);
  if (!remote || remote.size !== asset.bytes || remote.state !== 'uploaded') throw new Error(`Published asset missing or incomplete: ${asset.name}`);
  if (remote.digest) {
    if (remote.digest !== `sha256:${asset.sha256}`) throw new Error(`Published digest mismatch: ${asset.name}`);
  } else {
    const bytes = execFileSync('gh', ['api', `repos/${repo}/releases/assets/${remote.id}`, '-H', 'Accept: application/octet-stream'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error(`Downloaded asset digest mismatch: ${asset.name}`);
  }
}
console.log(JSON.stringify({ tag: release.tag, commit: manifest.commit, url: published.html_url, prerelease: published.prerelease, assets: published.assets.map(a => ({ name: a.name, bytes: a.size, state: a.state, digest: a.digest ?? null })) }, null, 2));
