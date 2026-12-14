// SPDX-License-Identifier: Apache-2.0
// Optional self-host deployment path; credentials are supplied by the host only.
import './package-worker.mjs';
import { readFile } from 'node:fs/promises';
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const scriptName = process.env.RTS_WORKER_NAME || 'rts-256-prealpha';
if (!accountId || !token) throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in your environment. Do not commit them.');
if (!/^[a-f0-9]{32}$/.test(accountId) || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(scriptName)) throw new Error('Invalid account or Worker name');
const payload = JSON.parse(await readFile(new URL('../.tmp/worker-upload.json', import.meta.url), 'utf8'));
const form = new FormData();
form.append('metadata', new Blob([JSON.stringify(payload.metadata)], { type: 'application/json' }));
for (const [name, source] of Object.entries(payload.modules)) form.append(name, new Blob([source], { type: 'application/javascript+module' }), name);
async function api(path, method, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (!(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, { method, headers, body: body instanceof FormData ? body : JSON.stringify(body) });
  const json = await response.json();
  if (!response.ok || !json.success) throw new Error(`Cloudflare ${response.status}: ${JSON.stringify(json.errors || [])}`);
  return json.result;
}
const result = await api(`/accounts/${accountId}/workers/scripts/${scriptName}`, 'PUT', form);
await api(`/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`, 'POST', { enabled: true });
console.log(JSON.stringify({ deployed: scriptName, version: result?.deployment_id || result?.id || null, next: 'Verify /health and two independent guest sessions. Deploying interrupts active pre-alpha rooms.' }, null, 2));
