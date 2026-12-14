// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const assets = {};
for (const [url, path, type] of [
  ['/', 'public/index.html', 'text/html; charset=utf-8'],
  ['/styles.css', 'public/styles.css', 'text/css; charset=utf-8'],
  ['/app.mjs', 'public/app.mjs', 'text/javascript; charset=utf-8'],
  ['/network-coordinator.mjs', 'public/network-coordinator.mjs', 'text/javascript; charset=utf-8'],
  ['/shared/sim.mjs', 'shared/sim.mjs', 'text/javascript; charset=utf-8'],
  ['/agent-play.json', 'public/agent-play.json', 'application/json; charset=utf-8'],
]) assets[url] = { body: await readFile(resolve(root, path), 'utf8'), contentType: type };
assets['/index.html'] = assets['/'];
const modules = {};
for (const path of ['deploy/worker.mjs', 'deploy/room.mjs', 'shared/sim.mjs']) modules[path] = await readFile(resolve(root, path), 'utf8');
modules['deploy/assets.mjs'] = `// Generated from original source by tools/package-worker.mjs\nexport default ${JSON.stringify(assets)};\n`;
const metadata = JSON.parse(await readFile(resolve(root, 'deploy/metadata.json'), 'utf8'));
const payload = { metadata, modules };
await mkdir(resolve(root, '.tmp'), { recursive: true });
await writeFile(resolve(root, '.tmp/worker-upload.json'), JSON.stringify(payload));
console.log(`Prepared ${Object.keys(modules).length} source modules and ${Object.keys(assets).length} asset routes in .tmp/worker-upload.json`);
