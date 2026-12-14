// SPDX-License-Identifier: Apache-2.0
import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const paths = [];
async function walk(dir) {
  for (const entry of await readdir(resolve(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const path = `${dir ? dir + '/' : ''}${entry.name}`;
    if (entry.isDirectory()) await walk(path);
    else if (path.endsWith('.mjs')) paths.push(path);
  }
}
await walk('');
for (const path of paths) {
  const result = spawnSync(process.execPath, ['--check', resolve(root, path)], { encoding: 'utf8' });
  if (result.status !== 0) { console.error(path, result.stderr); process.exit(1); }
}
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (pkg.dependencies || pkg.devDependencies) throw new Error('Review new dependencies and licensing before release.');
for (const path of ['LICENSE', 'README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'docs/ROADMAP.md', 'docs/STATUS.json']) await readFile(resolve(root, path));
console.log(`Syntax and release essentials passed (${paths.length} JavaScript modules; no package dependencies).`);
