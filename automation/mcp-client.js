#!/usr/bin/env node
'use strict';

/**
 * Minimal MCP client (streamable HTTP) for the n8n MCP server.
 *
 * Usage:
 *   node mcp-client.js auth            # register client + open browser, store tokens
 *   node mcp-client.js status          # show who we are authenticated as
 *   node mcp-client.js tools           # tools/list
 *   node mcp-client.js call <tool> [json] [--json]
 *
 * Tokens are cached in .mcp-token.json (never commit this file).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BASE = (process.env.N8N_BASE_URL || '').replace(/\/$/, '');
if (!BASE) {
  console.error('Set N8N_BASE_URL first, e.g. N8N_BASE_URL=https://your-instance.app.n8n.cloud node automation/mcp-client.js auth');
  process.exit(1);
}
const MCP_URL = `${BASE}/mcp-server/http`;
const REDIRECT_PORT = Number(process.env.MCP_REDIRECT_PORT || 8931);
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;
const TOKEN_FILE = path.join(__dirname, '.mcp-token.json');

const SCOPES = [
  'workflow:read', 'workflow:create', 'workflow:update', 'workflow:import',
  'workflow:export', 'workflow:execute', 'workflow:activate', 'workflow:deactivate',
  'workflow:list', 'workflow:delete',
  'execution:read', 'execution:list', 'execution:delete',
  'credential:read', 'credential:list',
  'dataTable:read', 'dataTable:list', 'dataTableRow:read',
  'project:read', 'project:list', 'user:read',
].join(' ');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function loadStore() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return {}; }
}

function saveStore(data) {
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json, headers: res.headers };
}

/* ------------------------------------------------------------------ */
/* OAuth                                                               */
/* ------------------------------------------------------------------ */

async function register() {
  const store = loadStore();
  const { status, json } = await postJson(`${BASE}/mcp-oauth/register`, {
    client_name: 'agentplace-workflow-client',
    redirect_uris: [REDIRECT_URI],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPES,
  });
  if (status !== 200 && status !== 201) {
    throw new Error(`Client registration failed (${status}): ${JSON.stringify(json)}`);
  }
  store.client = {
    client_id: json.client_id,
    client_secret: json.client_secret,
    redirect_uri: REDIRECT_URI,
  };
  saveStore(store);
  return store.client;
}

function buildAuthorizeUrl(client, codeVerifier, state) {
  const url = new URL(`${BASE}/mcp-oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.client_id);
  url.searchParams.set('redirect_uri', client.redirect_uri);
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', b64url(crypto.createHash('sha256').update(codeVerifier).digest()));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', MCP_URL);
  return url.toString();
}

async function exchangeCode(client, code, codeVerifier) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: client.redirect_uri,
    client_id: client.client_id,
    code_verifier: codeVerifier,
    resource: MCP_URL,
  });
  if (client.client_secret) form.set('client_secret', client.client_secret);

  const res = await fetch(`${BASE}/mcp-oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${text}`);
  const json = JSON.parse(text);
  const store = loadStore();
  store.token = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: json.expires_in ? Date.now() + json.expires_in * 1000 : null,
    scope: json.scope,
  };
  saveStore(store);
  return store.token;
}

async function refreshToken(client) {
  const store = loadStore();
  if (!store.token?.refresh_token) throw new Error('No refresh token; run `auth` again.');
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: store.token.refresh_token,
    client_id: client.client_id,
    resource: MCP_URL,
  });
  const res = await fetch(`${BASE}/mcp-oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Refresh failed (${res.status}): ${text} - run \`auth\` again.`);
  const json = JSON.parse(text);
  store.token = {
    access_token: json.access_token,
    refresh_token: json.refresh_token || store.token.refresh_token,
    expires_at: json.expires_in ? Date.now() + json.expires_in * 1000 : null,
    scope: json.scope,
  };
  saveStore(store);
  return store.token;
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch { /* user can copy the URL manually */ }
}

async function auth() {
  const store = loadStore();
  const client = store.client?.client_id ? store.client : await register();
  const codeVerifier = b64url(crypto.randomBytes(32));
  const state = b64url(crypto.randomBytes(16));
  const authorizeUrl = buildAuthorizeUrl(client, codeVerifier, state);

  console.log('\nOpen this URL and approve access:\n');
  console.log(authorizeUrl + '\n');
  console.log(`Waiting for the callback on ${REDIRECT_URI} ...\n`);
  openBrowser(authorizeUrl);

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${REDIRECT_PORT}`);
      if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const err = u.searchParams.get('error');
      const gotCode = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      res.writeHead(200, { 'content-type': 'text/html' });
      if (err) {
        res.end(`<h2>Authorization failed: ${err}</h2><p>${u.searchParams.get('error_description') || ''}</p>`);
        server.close(); reject(new Error(`Authorization denied: ${err}`)); return;
      }
      if (gotState !== state) {
        res.end('<h2>State mismatch - authorization rejected.</h2>');
        server.close(); reject(new Error('State mismatch')); return;
      }
      res.end('<h2>Authorized. You can close this tab and return to the terminal.</h2>');
      server.close(); resolve(gotCode);
    });
    server.on('error', reject);
    server.listen(REDIRECT_PORT, '127.0.0.1');
    const timeoutMs = Number(process.env.MCP_AUTH_TIMEOUT_MIN || 20) * 60 * 1000;
    setTimeout(() => { server.close(); reject(new Error(`Timed out after ${timeoutMs / 60000} minutes`)); }, timeoutMs).unref();
  });

  const token = await exchangeCode(client, code, codeVerifier);
  console.log('Token stored. Scope:', token.scope || '(default)');
}

/* ------------------------------------------------------------------ */
/* MCP transport                                                       */
/* ------------------------------------------------------------------ */

let sessionId = null;

async function accessToken() {
  const store = loadStore();
  if (!store.token?.access_token) throw new Error('Not authenticated. Run: node mcp-client.js auth');
  if (store.token.expires_at && Date.now() > store.token.expires_at - 60_000) {
    return (await refreshToken(store.client)).access_token;
  }
  return store.token.access_token;
}

function parseBody(text, contentType) {
  if ((contentType || '').includes('text/event-stream')) {
    const messages = [];
    for (const block of text.split(/\n\n/)) {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (data && data !== '[DONE]') {
        try { messages.push(JSON.parse(data)); } catch { /* ignore keepalive */ }
      }
    }
    return messages[messages.length - 1] || null;
  }
  if (!text.trim()) return null;
  return JSON.parse(text);
}

async function rpc(method, params, { notification = false } = {}) {
  const token = await accessToken();
  const body = notification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: ++rpc.seq, method, params };

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;

  const text = await res.text();
  if (!res.ok) throw new Error(`MCP ${method} failed (${res.status}): ${text.slice(0, 800)}`);
  if (notification) return null;
  const msg = parseBody(text, res.headers.get('content-type'));
  if (msg?.error) throw new Error(`MCP error: ${JSON.stringify(msg.error)}`);
  return msg?.result ?? msg;
}
rpc.seq = 0;

async function connect() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agentplace-workflow-client', version: '1.0.0' },
  });
  await rpc('notifications/initialized', {}, { notification: true });
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case 'auth':
      await auth();
      return;

    case 'status': {
      const store = loadStore();
      if (!store.token?.access_token) { console.log('Not authenticated.'); return; }
      console.log('client_id :', store.client?.client_id);
      console.log('scope     :', store.token.scope);
      console.log('expires   :', store.token.expires_at ? new Date(store.token.expires_at).toISOString() : 'n/a');
      return;
    }

    case 'tools': {
      await connect();
      const result = await rpc('tools/list', {});
      for (const t of result.tools || []) {
        console.log(`\n${t.name}`);
        console.log(`  ${(t.description || '').split('\n')[0]}`);
        const props = t.inputSchema?.properties;
        if (props) console.log(`  params: ${Object.keys(props).join(', ')}`);
      }
      console.log(`\n${(result.tools || []).length} tools`);
      return;
    }

    case 'call': {
      const tool = rest[0];
      const rawArgs = rest[1] && !rest[1].startsWith('--') ? rest[1] : '{}';
      await connect();
      const result = await rpc('tools/call', { name: tool, arguments: JSON.parse(rawArgs) });
      const asJson = rest.includes('--json');
      const content = result?.content || [];
      if (asJson) { console.log(JSON.stringify(result, null, 2)); return; }
      for (const part of content) {
        if (part.type === 'text') console.log(part.text);
        else console.log(JSON.stringify(part, null, 2));
      }
      if (result?.isError) { console.error('\n[tool reported an error]'); process.exitCode = 1; }
      return;
    }

    default:
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, ''));
  }
}

main().catch((err) => { console.error('ERROR:', err.message); process.exit(1); });
