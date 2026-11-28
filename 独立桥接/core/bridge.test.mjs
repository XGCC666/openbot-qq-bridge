import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createBridge } from './index.mjs';

const qqRequire = createRequire(new URL('../../qq-transport/package.json', import.meta.url));
const { WebSocketServer } = qqRequire('ws');
const appIds = ['101', '202'];
const agentIds = ['agent-a', 'agent-b'];

async function until(label, read) {
  const end = Date.now() + 6_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(15);
  } while (Date.now() < end);
  assert.fail(`Timed out waiting for ${label}`);
}

async function fixture(t) {
  const root = await mkdtemp(fileURLToPath(new URL('./.bridge-test-', import.meta.url)));
  const dataDir = join(root, 'state');
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = join(root, 'appdata');
  const discovery = join(process.env.APPDATA, 'OpenBot', 'automation');
  await mkdir(discovery, { recursive: true });
  const bridges = [];
  const servers = [];
  const requests = [];
  const byDelivery = new Map();
  const sockets = new Map();
  const sends = [];
  const unexpected = [];
  const secretReads = [];
  const secretByApp = new Map(appIds.map((appId) => [appId, `mock-secret-${appId}`]));
  const tokenByApp = new Map();
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(ws, 'listening');
  let sequence = 0;
  let failSend = false;
  let blockEnqueue = false;
  let receipt = (delivery) => ({ messageId: `message-${delivery.id}`, deliveries: [delivery] });
  let host;

  t.after(async () => {
    for (const bridge of bridges.reverse()) await bridge.stop();
    for (const server of servers) await closeHttp(server);
    for (const socket of ws.clients) socket.terminate();
    await new Promise((resolve) => ws.close(resolve));
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });

  function closeHttp(server) {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  }

  async function startHost(token) {
    const server = createServer(async (req, res) => {
      try {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401).end('{}');
          return;
        }
        const log = { method: req.method, url: req.url, token };
        requests.push(log);
        const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
        if (req.method === 'GET' && req.url === '/v1/agents') {
          json(200, agentIds.map((id) => ({ id, name: `Fixture ${id}`, routines: [] })));
          return;
        }
        const match = /^\/v1\/agents\/(agent-[ab])\/(messages|deliveries\/([A-Za-z0-9-]+))$/.exec(req.url);
        if (req.method === 'POST' && match?.[2] === 'messages') {
          const buffers = [];
          for await (const chunk of req) buffers.push(chunk);
          const body = JSON.parse(Buffer.concat(buffers));
          log.body = body;
          const delivery = { id: `delivery-${byDelivery.size + 1}`, recipientAgentId: match[1], status: 'queued', position: 1 };
          byDelivery.set(delivery.id, { delivery, body, result: { id: delivery.id, status: 'queued', turnId: null, answer: null, error: null } });
          if (blockEnqueue) return;
          json(202, receipt(delivery));
          return;
        }
        const item = match?.[3] && byDelivery.get(match[3]);
        if (req.method === 'GET' && item?.delivery.recipientAgentId === match[1]) {
          log.resultStatus = item.result.status;
          json(200, item.result);
          return;
        }
        unexpected.push(`unexpected OpenBot route: ${req.method} ${req.url}`);
        json(404, {});
      } catch (error) {
        unexpected.push(error.message);
        res.writeHead(500).end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    const old = host;
    host = server;
    if (old) await closeHttp(old);
    await writeFile(join(discovery, 'headers'), `Authorization: Bearer ${token}\n`);
    await writeFile(join(discovery, 'url'), `http://127.0.0.1:${server.address().port}`);
    return server.address().port;
  }

  function dispatch(socket, type, data) {
    socket.send(JSON.stringify({ op: 0, t: type, d: data, s: ++sequence }));
  }

  ws.on('connection', (socket) => {
    socket.on('error', () => {});
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    socket.on('message', (bytes) => {
      const frame = JSON.parse(bytes);
      if (frame.op === 2 || frame.op === 6) {
        const appId = tokenByApp.get(frame.d.token);
        if (!appId) {
          unexpected.push('QQ identify with unknown mock token');
          return;
        }
        sockets.set(appId, socket);
        dispatch(socket, frame.op === 2 ? 'READY' : 'RESUMED', { session_id: `mock-session-${appId}` });
      } else if (frame.op !== 1) unexpected.push(`unexpected QQ gateway op: ${frame.op}`);
    });
  });

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.href === 'https://bots.qq.com/app/getAppAccessToken' && init.method === 'POST') {
      const { appId, clientSecret } = JSON.parse(init.body);
      if (secretByApp.get(appId) !== clientSecret) return Response.json({}, { status: 401 });
      const token = `mock-token-${appId}`;
      tokenByApp.set(`QQBot ${token}`, appId);
      return Response.json({ access_token: token, expires_in: 7200 });
    }
    if (url.href === 'https://api.sgroup.qq.com/gateway' && init.method === 'GET') {
      return Response.json({ url: `ws://127.0.0.1:${ws.address().port}` });
    }
    if (url.origin === 'https://api.sgroup.qq.com' && init.method === 'POST'
        && /^\/v2\/(users|groups)\/[A-Za-z0-9-]+\/messages$/.test(url.pathname)) {
      sends.push({ appId: tokenByApp.get(init.headers.Authorization), path: url.pathname, body: JSON.parse(init.body) });
      if (failSend) throw new Error('mock send response lost');
      return Response.json({ id: `sent-${sends.length}` });
    }
    unexpected.push(`unexpected QQ HTTP route: ${init.method} ${url.href}`);
    throw new Error('External network disabled for tests');
  });

  function bridge() {
    const instance = createBridge({ dataDir, async getCredentials(appId) {
      secretReads.push(appId);
      return { appId, appSecret: secretByApp.get(appId) };
    } });
    bridges.push(instance);
    return instance;
  }

  function group(appId, msgId, options = {}) {
    const { text = `test-${appId}`, sender = 'sender', target = 'shared-group', bot = false,
      type = 'GROUP_AT_MESSAGE_CREATE', timestamp = new Date().toISOString() } = options;
    dispatch(sockets.get(appId), type, {
      id: msgId, group_openid: target, content: `<@!${appId}> ${text}`, timestamp,
      author: { member_openid: sender, bot },
    });
  }

  function c2c(appId, msgId, sender) {
    dispatch(sockets.get(appId), 'C2C_MESSAGE_CREATE', {
      id: msgId, content: 'direct test', timestamp: new Date().toISOString(), author: { user_openid: sender },
    });
  }

  function finish(item, answer, status = 'completed', extra = {}) {
    item.result = { id: item.delivery.id, status, turnId: 'turn-fixture', answer, error: null, ...extra };
  }

  async function setup(instance, apps = appIds) {
    await instance.start();
    for (const appId of apps) {
      await instance.bind({ appId, agentId: agentIds[appIds.indexOf(appId)] });
      await instance.setEnabled({ appId, enabled: true });
    }
    await until('QQ ready', async () => (await instance.snapshot()).bots.every((bot) => bot.status === 'connected'));
  }

  const route = (appId, senderId = 'sender', targetId = 'shared-group') => ({ appId, kind: 'group', targetId, senderId });
  const pending = async (instance, r) => until(`pending ${r.appId}/${r.senderId}`, async () => {
    const lookup = (await instance.snapshot()).bots.find((bot) => bot.appId === r.appId);
    return lookup?.pending.some((row) => row.kind === r.kind && row.senderId === r.senderId && row.targetId === r.targetId);
  });

  return { dataDir, discovery, bridge, startHost, group, c2c, setup, route, pending, requests, byDelivery, sockets, sends,
    finish, secretReads, secretByApp, setFailSend: (value) => { failSend = value; },
    setBlockEnqueue: (value) => { blockEnqueue = value; }, setReceipt: (value) => { receipt = value; } };
}

test('two QQ SDK connections isolate same-group same-id replies, authorization and persisted replay', async (t) => {
  const f = await fixture(t);
  await f.startHost('mock-local-token-one');
  const bridge = f.bridge();
  assert.deepEqual(await bridge.listAgents(), [{ id: 'agent-a', name: 'Fixture agent-a' }, { id: 'agent-b', name: 'Fixture agent-b' }]);
  await bridge.bind({ appId: '101', agentId: 'agent-a' });
  await bridge.start();
  assert.deepEqual((await bridge.snapshot()).bots[0], {
    appId: '101', agentId: 'agent-a', enabled: false, status: 'paused', allowed: [], pending: [],
  });
  assert.deepEqual(f.secretReads, []);
  const conflicts = await Promise.allSettled([
    bridge.bind({ appId: '202', agentId: 'agent-a' }), bridge.bind({ appId: '101', agentId: 'agent-b' }),
  ]);
  assert.ok(conflicts.every((result) => result.reason?.code === 'binding_conflict'));
  await assert.rejects(bridge.allow(f.route('101')), { code: 'sender_not_pending' });
  await f.setup(bridge);

  for (const appId of appIds) {
    f.group(appId, 'ordinary', { type: 'GROUP_MESSAGE_CREATE', sender: 'ordinary' });
    f.group(appId, 'group-bot', { bot: true, sender: 'another-bot' });
    f.group(appId, 'before-approval', { text: 'DO-NOT-STORE-PRIVATE-BODY' });
    await f.pending(bridge, f.route(appId));
    assert.deepEqual((await bridge.snapshot()).bots.find((bot) => bot.appId === appId).pending,
      [{ kind: 'group', targetId: 'shared-group', senderId: 'sender' }]);
    await bridge.allow(f.route(appId));
    f.group(appId, 'before-approval', { text: 'DO-NOT-STORE-PRIVATE-BODY' });
  }
  f.c2c('101', 'different-room', 'different-person');
  const direct = { appId: '101', kind: 'c2c', targetId: 'different-person', senderId: 'different-person' };
  await f.pending(bridge, direct);
  await assert.rejects(bridge.allow(direct), { code: 'conversation_conflict' });
  await assert.rejects(bridge.allow({ ...direct, targetId: 'different-target' }), { code: 'invalid_sender' });
  f.group('101', 'other-member', { sender: 'other-member' });
  await f.pending(bridge, f.route('101', 'other-member'));
  assert.equal(f.byDelivery.size, 0);
  await bridge.allow(f.route('101', 'other-member'));
  assert.equal((await bridge.snapshot()).bots[0].allowed.length, 2);

  for (const appId of appIds) for (let i = 0; i < 5; i++) f.group(appId, 'same-id');
  await until('two agent deliveries', () => f.byDelivery.size === 2);
  for (const item of f.byDelivery.values()) {
    const { recipientAgentId } = item.delivery;
    const appId = appIds[agentIds.indexOf(recipientAgentId)];
    assert.ok(item.body.text.endsWith(`test-${appId}`));
    assert.match(item.body.clientMessageId, /^qq-bridge:[a-f0-9]{64}$/);
    f.finish(item, `answer-${appId}`);
  }
  assert.equal(new Set([...f.byDelivery.values()].map((item) => item.body.clientMessageId)).size, 2);
  await until('two QQ replies', () => f.sends.length === 2);
  assert.deepEqual(f.sends.toSorted((a, b) => a.appId.localeCompare(b.appId)), appIds.map((appId) => ({
    appId, path: '/v2/groups/shared-group/messages', body: { msg_type: 0, msg_seq: 1, msg_id: 'same-id', content: `answer-${appId}` },
  })));

  await bridge.stop();
  const stored = await readFile(join(f.dataDir, 'bridge.sqlite'));
  assert.equal(stored.includes('DO-NOT-STORE-PRIVATE-BODY'), false);
  assert.equal(stored.includes('mock-secret-'), false);
  const db = new DatabaseSync(join(f.dataDir, 'bridge.sqlite'), { readOnly: true });
  assert.ok(db.prepare('SELECT seenAt FROM pending LIMIT 1').get()?.seenAt > 0);
  db.close();
  const restarted = f.bridge();
  await restarted.start();
  await until('restored Bot connections', async () => (await restarted.snapshot()).bots.every((bot) => bot.status === 'connected'));
  for (const appId of appIds) f.group(appId, 'same-id');
  f.group('202', 'pending-barrier', { sender: 'barrier' });
  await f.pending(restarted, f.route('202', 'barrier'));
  assert.equal(f.byDelivery.size, 2);
  await restarted.setEnabled({ appId: '101', enabled: false });
  assert.equal((await restarted.snapshot()).bots[0].status, 'paused');
  await restarted.setEnabled({ appId: '101', enabled: true });
  await until('Bot resumed', async () => (await restarted.snapshot()).bots[0].status === 'connected');
  await restarted.remove({ appId: '101' });
  assert.deepEqual((await restarted.snapshot()).bots.map((bot) => bot.appId), ['202']);
});

test('re-reads Local scripts after host restart; ignores late, blank, failed, revoked and uncertain answers', async (t) => {
  const f = await fixture(t);
  const oldPort = await f.startHost('mock-local-token-one');
  const bridge = f.bridge();
  await f.setup(bridge, ['101']);
  f.group('101', 'approval');
  await f.pending(bridge, f.route('101'));
  await bridge.allow(f.route('101'));
  f.group('101', 'host-restart', { text: 'host restart input' });
  const oldItem = await until('original host delivery', () => f.byDelivery.get('delivery-1'));
  await until('poll on original host', () => f.requests.some((item) => item.url.endsWith('/delivery-1')));
  const newPort = await f.startHost('mock-local-token-two');
  assert.notEqual(newPort, oldPort);
  f.finish(oldItem, 'from the new host');
  await until('reply after host rotation', () => f.sends.some((send) => send.body.msg_id === 'host-restart'));
  assert.ok(f.requests.some((item) => item.url.endsWith('/delivery-1') && item.token === 'mock-local-token-two'));
  assert.equal(f.requests.filter((item) => item.method === 'POST').length, 1);

  const now = new Date().toISOString();
  const nearDeadline = new Date(Date.now() - 74_550).toISOString();
  const endings = [
    ['late', nearDeadline, 'completed', 'too late'],
    ['blank', now, 'completed', '   '],
    ['failed', now, 'failed', 'not sent'],
    ['wrong-id', now, 'completed', 'not the right delivery'],
  ];
  for (const [msgId, timestamp] of endings) f.group('101', msgId, { text: msgId, timestamp });
  await until('four new deliveries', () => f.byDelivery.size === 5);
  const named = (name) => [...f.byDelivery.values()].find(({ body }) => body.text.endsWith(`\n${name}`));
  const late = named('late');
  await until('first read of the late delivery', () => f.requests.some((req) => req.url.endsWith(`/${late.delivery.id}`)));
  for (const [msgId, , status, answer] of endings) {
    if (msgId === 'late') continue;
    f.finish(named(msgId), answer, status, msgId === 'wrong-id' ? { id: 'unrelated-delivery' } : {});
  }
  await until('blank, failed and wrong-ID results were returned', () => endings.slice(1).every(([id, , status]) =>
    f.requests.some((req) => req.url.endsWith(`/${named(id).delivery.id}`) && req.resultStatus === status)));
  f.finish(late, 'too late');

  f.group('101', 'revoked', { text: 'revoked' });
  const revoked = await until('delivery before revoke', () => named('revoked'));
  await bridge.revoke(f.route('101'));
  f.finish(revoked, 'revoked content');
  f.group('101', 'authorize-again');
  await f.pending(bridge, f.route('101'));
  await bridge.allow(f.route('101'));
  f.setFailSend(true);
  f.group('101', 'unknown-send', { text: 'unknown' });
  f.finish(await until('unknown-send delivery', () => named('unknown')), 'unknown outcome');
  await until('single send attempt', () => f.sends.some((send) => send.body.msg_id === 'unknown-send'));
  f.group('101', 'unknown-send', { text: 'unknown' });
  const skipped = new Set(endings.map(([id]) => id));
  assert.equal(f.requests.some((req) => req.url.endsWith(`/${late.delivery.id}`) && req.resultStatus === 'completed'), false);

  f.group('101', 'restart-late', { text: 'restart-late' });
  const beforeStop = await until('delivery pending before bridge stop', () => named('restart-late'));
  await bridge.stop();
  f.finish(beforeStop, 'old result after stop');
  f.setFailSend(false);
  await bridge.start();
  await until('bot after stop and start', async () => (await bridge.snapshot()).bots[0]?.status === 'connected');
  f.group('101', 'restart-late', { text: 'restart-late' });
  f.group('101', 'post-stop-barrier', { sender: 'barrier' });
  await f.pending(bridge, f.route('101', 'barrier'));
  assert.equal([...f.byDelivery.values()].filter((item) => item.body.text.endsWith('\nrestart-late')).length, 1);
  assert.equal(f.sends.some((send) => skipped.has(send.body.msg_id)), false);
  assert.deepEqual(f.sends.map((send) => send.body.msg_id), ['host-restart', 'unknown-send']);
});

test('refuses off-loopback and redirects, validates receipt identity, and recovers a QQ socket', async (t) => {
  const f = await fixture(t);
  const port = await f.startHost('mock-local-token-one');
  const bridge = f.bridge();
  await writeFile(join(f.discovery, 'url'), 'http://localhost:8080');
  await assert.rejects(bridge.listAgents(), { code: 'openbot_invalid_discovery' });
  await assert.rejects(bridge.bind({ appId: '101', agentId: '../agent-b' }), { code: 'invalid_agent_id' });
  const redirects = [];
  const redirector = createServer((req, res) => {
    redirects.push(req.url);
    res.writeHead(302, { Location: `http://127.0.0.1:${port}/v1/agents` }).end();
  });
  redirector.listen(0, '127.0.0.1');
  await once(redirector, 'listening');
  t.after(() => new Promise((resolve) => redirector.close(resolve)));
  await writeFile(join(f.discovery, 'url'), `http://127.0.0.1:${redirector.address().port}`);
  await assert.rejects(bridge.listAgents(), { code: 'openbot_redirect_refused' });
  assert.deepEqual(redirects, ['/v1/agents']);
  assert.deepEqual(f.requests, []);
  await writeFile(join(f.discovery, 'url'), `http://127.0.0.1:${port}`);
  await f.setup(bridge, ['101']);

  const firstSocket = f.sockets.get('101');
  f.secretByApp.set('101', 'mock-rotated-secret');
  firstSocket.close(1000);
  await until('new QQ gateway socket', () => f.sockets.get('101') !== firstSocket);
  assert.ok(f.secretReads.filter((id) => id === '101').length >= 2);
  const direct = { appId: '101', kind: 'c2c', targetId: 'contact', senderId: 'contact' };
  f.c2c('101', 'discover-contact', 'contact');
  await f.pending(bridge, direct);
  await bridge.allow(direct);

  f.setReceipt((delivery) => ({ messageId: 'bad-receipt', deliveries: [{ ...delivery, recipientAgentId: 'agent-b' }] }));
  f.c2c('101', 'invalid-receipt', 'contact');
  await until('POST with bad receipt', () => f.byDelivery.size === 1);
  f.setReceipt((delivery) => ({ messageId: 'good-receipt', deliveries: [delivery] }));
  f.c2c('101', 'direct-good', 'contact');
  f.finish(await until('valid delivery', () => f.byDelivery.get('delivery-2')), 'only this direct reply');
  await until('direct reply', () => f.sends.length === 1);
  assert.equal(f.requests.some((item) => item.url.endsWith('/delivery-1')), false);
  assert.deepEqual(f.sends, [{ appId: '101', path: '/v2/users/contact/messages', body: {
    content: 'only this direct reply', msg_id: 'direct-good', msg_seq: 1, msg_type: 0,
  } }]);

  f.setBlockEnqueue(true);
  f.c2c('101', 'post-unknown', 'contact');
  await until('accepted POST with no response', () => f.byDelivery.size === 3);
  await bridge.stop();
  f.setBlockEnqueue(false);
  await bridge.start();
  await until('QQ restarted', async () => (await bridge.snapshot()).bots[0]?.status === 'connected');
  f.c2c('101', 'post-unknown', 'contact');
  f.c2c('101', 'barrier', 'another-contact');
  await f.pending(bridge, { ...direct, targetId: 'another-contact', senderId: 'another-contact' });
  assert.equal(f.byDelivery.size, 3);
  assert.equal(f.sends.length, 1);
});
