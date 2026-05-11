// Standalone token-refresh — kjøres av systemd-timer hver 6t.
// Leser tokens.json, kaller Tesla /oauth2/v3/token med refresh_token,
// oppdaterer fil. Tesla roterer refresh_token, så vi må alltid skrive ny.

import { readFile, writeFile, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';

// Last config fra backendconfig.json — samme fil som server.js bruker.
const CONFIG_PATH = process.env.BACKEND_CONFIG_PATH ?? './backendconfig.json';
const _config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));

const TOKEN_FILE = process.env.TOKEN_FILE ?? _config.paths.tokens_file;
const CLIENT_ID = process.env.TESLA_CLIENT_ID ?? _config.tesla.client_id;
const TOKEN_URL = _config.tesla.token_url;

let existing;
try {
  existing = JSON.parse(await readFile(TOKEN_FILE, 'utf8'));
} catch (e) {
  console.error(`refresh-tokens: cannot read ${TOKEN_FILE}: ${e.message}`);
  process.exit(1);
}

if (!existing.refresh_token) {
  console.error('refresh-tokens: no refresh_token in tokens.json — re-OAuth needed');
  process.exit(1);
}

const resp = await fetch(TOKEN_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: existing.refresh_token,
  }),
});

if (!resp.ok) {
  const body = await resp.text();
  console.error(`refresh-tokens: HTTP ${resp.status} from Tesla: ${body}`);
  process.exit(1);
}

const fresh = await resp.json();
const merged = { ...existing, ...fresh, obtained_at: Date.now() };
await writeFile(TOKEN_FILE, JSON.stringify(merged, null, 2));
await chmod(TOKEN_FILE, 0o600);
console.log(`refresh-tokens: ok at ${new Date().toISOString()}, new access_token expires in ${fresh.expires_in}s`);
