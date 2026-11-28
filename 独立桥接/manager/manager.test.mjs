import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCredentialStore, windowsCipher } from './credentials.mjs';
import { createManagerHttp, launchProof, newToken } from './http.mjs';
import { startManager } from './server.mjs';

const testsRoot = fileURLToPath(new URL('.', import.meta.url));
const secret = 'FAKE:test-credential!234';
const discovered = { appId: '111111', kind: 'group', targetId: 'fake-group', senderId: 'fake-member' };

async function fixtureDirectory(t, beforeCleanup = () => undefined) {
  const path = await mkdtemp(join(testsRoot, '.test-'));
  t.after(async () => {
    await beforeCleanup();
    await rm(path, { recursive: true, force: true });
  });
  return path;
}

function browser(origin, path, { token, body, originHeader = origin, extra = {} } = {}) {
  return fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Bridge-Request': '1',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: originHeader }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function raw(origin, path, headers) {
  return new Promise((resolve, reject) => {
    httpRequest(new URL(path, origin), { headers }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    }).on('error', reject).end();
  });
}

function fakeBridge() {
  const bots = [];
  return {
    async start() {},
    async stop() {},
    async listAgents() { return [{ id: 'agent-a', name: '模拟 Agent', private: secret }]; },
    async snapshot() { return { bots }; },
    async bind({ appId, agentId }) {
      if (agentId !== 'agent-a') throw Object.assign(new Error(secret), { code: 'agent_not_found' });
      bots.push({ appId, agentId, enabled: false, status: 'paused', pending: [], allowed: [], private: secret });
    },
    async setEnabled({ appId, enabled }) {
      const bot = bots.find((item) => item.appId === appId);
      bot.enabled = enabled;
      bot.status = enabled ? 'connected' : 'paused';
      if (enabled) bot.pending.push({ ...discovered, content: secret });
    },
    async remove() { bots.length = 0; },
    async allow({ appId, ...route }) {
      const bot = bots.find((item) => item.appId === appId);
      const index = bot.pending.findIndex(({ targetId, senderId }) => targetId === route.targetId && senderId === route.senderId);
      if (index === -1) throw Object.assign(new Error(secret), { code: 'sender_not_pending' });
      bot.pending.splice(index, 1);
      bot.allowed.push(route);
    },
    async revoke({ appId }) { bots.find((item) => item.appId === appId).allowed = []; },
  };
}

test('loopback Host, Origin, launch tickets, sessions and authenticated reopening', async (t) => {
  let time = Date.now();
  const launchSecret = newToken();
  const manager = await createManagerHttp({ bridge: fakeBridge(), credentials: {}, launchSecret, now: () => time });
  t.after(manager.close);
  const origin = await manager.listen(0);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(await raw(origin, '/', { Host: 'example.test' }), 403);
  assert.equal(await raw(origin, '/', { Host: `localhost:${new URL(origin).port}` }), 403);
  assert.equal(await raw(origin, '/', { Origin: 'null' }), 403);
  assert.equal(await raw(origin, '/', { 'X-Forwarded-Host': new URL(origin).host }), 403);
  const page = await fetch(origin);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /connect-src 'self'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const html = await page.text();
  assert.doesNotMatch(html, new RegExp(launchSecret));
  assert.match(html, /<title>IM 管理中心<\/title>/);
  assert.deepEqual(Array.from(html.matchAll(/\b(?:href|src)="([^"]+)"/g), ([, url]) => url), [
    '/style.css', '/app.js', 'openbot://plugins/telegram', 'openbot://plugins/discord',
    'openbot://plugins/slack', 'openbot://plugins/whatsapp',
  ]);
  const platforms = ['qq', 'telegram', 'discord', 'slack', 'whatsapp'];
  assert.deepEqual(Array.from(html.matchAll(/role="tab"[^>]*aria-controls="panel-([a-z]+)"/g), ([, id]) => id), platforms);
  assert.deepEqual(Array.from(html.matchAll(/role="tabpanel"[^>]*aria-labelledby="tab-([a-z]+)"/g), ([, id]) => id), platforms);
  assert.match(html, /id="workspace" hidden/);
  assert.match(html, /id="bind-fields" disabled/);

  const ticket = new URL(manager.issueLaunch()).hash.slice(1);
  assert.equal((await browser(origin, '/api/session', { body: { ticket }, originHeader: 'https://other.test' })).status, 403);
  assert.equal((await browser(origin, '/api/session', { body: { ticket }, extra: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await browser(origin, '/api/state')).status, 401);
  const { token } = await (await browser(origin, '/api/session', { body: { ticket } })).json();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await browser(origin, '/api/session', { body: { ticket } })).status, 401);
  assert.equal((await browser(origin, '/api/state', { token })).status, 200);
  assert.equal((await fetch(`${origin}/api/state`, { headers: { Authorization: `Bearer ${token}` } })).status, 403);

  const nonce = newToken();
  const launch = fetch.bind(null, `${origin}/api/launch`);
  const headers = {
    'X-Bridge-Time': String(time), 'X-Bridge-Nonce': nonce, 'Content-Length': '0',
    Authorization: `Bearer ${launchProof(launchSecret, `reopen:${time}:${nonce}`)}`,
  };
  assert.equal((await launch({ method: 'POST', headers: { ...headers, Origin: origin } })).status, 403);
  const { url, proof } = await (await launch({ method: 'POST', headers })).json();
  assert.equal(proof, launchProof(launchSecret, `opened:${nonce}:${url}`));
  assert.equal((await launch({ method: 'POST', headers })).status, 403);
  time += 91_000;
  assert.equal((await browser(origin, '/api/session', { body: { ticket: new URL(url).hash.slice(1) } })).status, 401);
  time += 12 * 60 * 60 * 1_000;
  assert.equal((await browser(origin, '/api/state', { token })).status, 401);
});

test('management API validates types, redacts responses, and manages discovered routes', async (t) => {
  const credentials = new Map();
  const manager = await createManagerHttp({
    bridge: fakeBridge(), launchSecret: newToken(),
    credentials: {
      async getCredentials(appId) { return { appId, appSecret: credentials.get(appId) }; },
      async save(appId, appSecret) { credentials.set(appId, appSecret); },
      async remove(appId) { credentials.delete(appId); },
    },
  });
  t.after(manager.close);
  const origin = await manager.listen(0);
  const { token } = await (await browser(origin, '/api/session', { body: { ticket: new URL(manager.issueLaunch()).hash.slice(1) } })).json();
  const get = (path) => browser(origin, path, { token });
  const post = (path, body) => browser(origin, path, { token, body });
  assert.deepEqual(await (await get('/api/agents')).json(), { agents: [{ id: 'agent-a', name: '模拟 Agent' }] });
  const rejected = await post('/api/bind', { appId: '111111', agentId: 'no-agent', appSecret: secret });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'agent_not_found');
  assert.equal(credentials.size, 0);
  const input = { appId: '111111', agentId: 'agent-a', appSecret: secret };
  assert.equal((await post('/api/bind', { ...input, vaultPath: 'file:///C:/do-not-read' })).status, 400);
  assert.equal((await post('/api/enabled', { appId: input.appId, enabled: 'false' })).status, 400);
  assert.equal((await post('/api/bind', { ...input, appSecret: 'x'.repeat(5000) })).status, 413);
  const bind = await (await post('/api/bind', input)).json();
  assert.deepEqual(bind.bots[0], { appId: '111111', agentId: 'agent-a', enabled: false, status: 'paused', pending: [], allowed: [] });
  const enabled = await (await post('/api/enabled', { appId: input.appId, enabled: true })).json();
  assert.deepEqual(enabled.bots[0].pending, [{ kind: 'group', targetId: 'fake-group', senderId: 'fake-member' }]);
  assert.equal((await post('/api/credentials', { appId: input.appId, appSecret: 'replacement' })).status, 409);
  assert.equal((await post('/api/allow', { ...discovered, senderId: 'stranger' })).status, 409);
  assert.equal((await (await post('/api/allow', discovered)).json()).bots[0].allowed.length, 1);
  assert.equal((await (await post('/api/revoke', discovered)).json()).bots[0].allowed.length, 0);
  assert.equal((await post('/api/enabled', { appId: input.appId, enabled: false })).status, 200);
  assert.equal((await post('/api/credentials', { appId: input.appId, appSecret: 'replacement' })).status, 200);
  assert.equal(credentials.get(input.appId), 'replacement');
  assert.deepEqual(await (await post('/api/remove', { appId: input.appId })).json(), { bots: [] });
  assert.equal(credentials.size, 0);
});

test('real Windows DPAPI persists only ciphertext and references only the requested AppID', { skip: process.platform !== 'win32' }, async (t) => {
  const dataDir = await fixtureDirectory(t);
  const vaultDir = join(dataDir, 'vault');
  await mkdir(vaultDir);
  const appId = '333333';
  const vaultPath = join(vaultDir, `${appId}.dpapi`);
  const fixture = Buffer.from(JSON.stringify({ version: 1, appId, appSecret: secret }));
  const encrypted = await windowsCipher.protect(fixture, `qq:${appId}`);
  await writeFile(vaultPath, encrypted);
  await writeFile(join(vaultDir, '444444.dpapi'), 'intentionally invalid unrelated fixture');
  const store = createCredentialStore(dataDir, vaultDir);
  assert.deepEqual(await store.getCredentials(appId), { appId, appSecret: secret });
  await store.save(appId, 'FAKE:new-value');
  const disk = await readFile(join(dataDir, 'credentials', `${appId}.dpapi`));
  assert.equal(disk.includes(Buffer.from('FAKE:new-value')), false);
  assert.deepEqual(await createCredentialStore(dataDir, vaultDir).getCredentials(appId), { appId, appSecret: 'FAKE:new-value' });
  await store.remove(appId);
  assert.deepEqual(await store.getCredentials(appId), { appId, appSecret: secret });
  await writeFile(join(vaultDir, '666666.dpapi'), encrypted);
  await assert.rejects(store.getCredentials('666666'), /dpapi_failed/);
  await assert.rejects(store.getCredentials('../333333'), /invalid_app_id/);
  await assert.rejects(store.getCredentials('555555'), { code: 'credential_missing' });
});

test('second launcher reuses the first instance and empty real core does not ask OpenBot for work', { skip: process.platform !== 'win32' }, async (t) => {
  let first;
  const dataDir = await fixtureDirectory(t, () => first?.close());
  const urls = [];
  const options = { dataDir, open: true, port: 0 };
  const injected = { show: async (url) => urls.push(url) };
  first = await startManager(options, injected);
  assert.equal(first.reused, false);
  const second = await startManager(options, { ...injected, createBridge() { assert.fail('must not start a second core'); } });
  assert.equal(second.reused, true);
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1]);
  assert.equal(new URL(urls[1]).origin, first.origin);
  const { token } = await (await browser(first.origin, '/api/session', { body: { ticket: new URL(urls[1]).hash.slice(1) } })).json();
  assert.deepEqual(await (await browser(first.origin, '/api/state', { token })).json(), { bots: [], vaultConfigured: false });
});
