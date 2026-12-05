#!/usr/bin/env node
'use strict';

/**
 * One-time helper, run on Daffa's laptop: Google consent for READ-ONLY Gmail on
 * artelamon@gmail.com, then write the credentials straight into the bot's env
 * on the VPS (/opt/siggy-bot/.env) over SSH. Nothing secret is printed.
 *
 *   kagi run sopmod -- node discord-bot/scripts/get-gmail-token.cjs
 *
 * GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET come from kagi (the same OAuth client
 * Sopmod uses for Calendar). Callback listens on 127.0.0.1 only.
 */

const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const ACCOUNT = 'artelamon@gmail.com';
const SSH_KEY = path.join(os.homedir(), '.ssh', 'kyou_vps');
const SSH_HOST = 'ubuntu@43.156.80.132';
const REMOTE_ENV = process.env.SIGGY_REMOTE_ENV || '/opt/siggy-bot/.env';

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET missing. Run through: kagi run sopmod -- node ...');
  process.exit(1);
}

function pushEnv(vars) {
  // Remote side reads KEY=VALUE lines from stdin, replaces those keys in .env.
  const remote = [
    'set -e',
    `f=${REMOTE_ENV}`,
    'tmp=$(mktemp)',
    'cp "$f" "$f.bak-gmail-$(date +%Y%m%d%H%M%S)"',
    'cat > "$tmp.new"',
    'keys=$(cut -d= -f1 "$tmp.new" | paste -sd"|")',
    'grep -vE "^(${keys})=" "$f" > "$tmp" || true',
    'cat "$tmp.new" >> "$tmp"',
    'cat "$tmp" > "$f"',
    'rm -f "$tmp" "$tmp.new"',
    'echo "env updated: $(cut -d= -f1 <<< "$keys" | tr "|" " ")"',
  ].join('\n');
  const body = Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  const b64 = Buffer.from(remote).toString('base64');
  const res = spawnSync('ssh', ['-i', SSH_KEY, SSH_HOST, `bash -c "$(echo ${b64} | base64 -d)"`],
    { input: body, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`ssh failed: ${res.stderr || res.status}`);
  process.stdout.write(res.stdout);
}

async function main() {
  const state = crypto.randomBytes(16).toString('hex');
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirectUri = `http://localhost:${server.address().port}`;

  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: `${SCOPE} openid email`, access_type: 'offline', prompt: 'consent',
    state, login_hint: ACCOUNT,
  }).toString();
  console.log(`\nOpen in the browser signed in as ${ACCOUNT}:\n\n${auth}\n\nWaiting (15 min)...`);

  const code = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 15 * 60 * 1000);
    server.on('request', (req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== '/') return res.writeHead(404).end();
      const done = (msg, ok) => { res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(msg); clearTimeout(t); };
      if (u.searchParams.get('error')) { done('Failed: ' + u.searchParams.get('error')); return reject(new Error(u.searchParams.get('error'))); }
      if (u.searchParams.get('state') !== state) { done('State mismatch'); return reject(new Error('state mismatch')); }
      done('Siggy Gmail access granted. You can close this tab.', true);
      resolve(u.searchParams.get('code'));
    });
  }).finally(() => server.close());

  const tok = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  }).then((r) => r.json());
  if (!tok.refresh_token) throw new Error('no refresh token: ' + (tok.error_description || tok.error || 'unknown'));
  if (!String(tok.scope || '').split(' ').includes(SCOPE)) throw new Error('Gmail read permission was not ticked on the consent screen. Nothing saved.');
  const email = tok.id_token ? JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url')).email : null;
  if (email && email.toLowerCase() !== ACCOUNT) throw new Error(`Wrong account: ${email}. Nothing saved.`);

  pushEnv({ GMAIL_CLIENT_ID: clientId, GMAIL_CLIENT_SECRET: clientSecret, GMAIL_REFRESH_TOKEN: tok.refresh_token });
  console.log(`Done. Gmail read-only for ${email || ACCOUNT} stored on the VPS.`);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
