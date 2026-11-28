import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { createQqTransport } from 'openbot-qq-transport';

async function until(predicate, label) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
    await sleep(10);
  }
}

async function mockPlatform(t, { autoReady = true } = {}) {
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(ws, 'listening');
  const gatewayUrl = `ws://127.0.0.1:${ws.address().port}`;
  const bots = new Map();
  const handshakes = [];
  const tokenRequests = [];
  const sends = [];
  const unexpected = [];
  const transports = [];
  let nextSend;
  let nextDiscovery;
  let connections = 0;
  let sequence = 0;

  function dispatch(socket, type, data) {
    socket.send(JSON.stringify({ op: 0, t: type, d: data, s: ++sequence }));
  }

  ws.on('connection', socket => {
    connections++;
    socket.on('error', error => unexpected.push(error.message));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes);
      if (frame.op === 2 || frame.op === 6) {
        const token = frame.d.token;
        handshakes.push(frame);
        bots.set(token, socket);
        if (autoReady) {
          dispatch(socket, frame.op === 2 ? 'READY' : 'RESUMED', {
            session_id: `session-${token}`,
          });
        }
      } else if (frame.op !== 1) {
        unexpected.push(`Unexpected gateway op ${frame.op}`);
      }
    });
  });

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.href === 'https://bots.qq.com/app/getAppAccessToken' && init.method === 'POST') {
      const creds = JSON.parse(init.body);
      tokenRequests.push(creds);
      if (creds.clientSecret !== `test-secret-${creds.appId}`) {
        return Response.json({ message: creds.clientSecret }, { status: 401 });
      }
      return Response.json({ access_token: `test-token-${creds.appId}`, expires_in: 7200 });
    }
    if (url.href === 'https://api.sgroup.qq.com/gateway' && init.method === 'GET') {
      if (nextDiscovery) return await nextDiscovery();
      return Response.json({ url: gatewayUrl });
    }
    if (url.origin === 'https://api.sgroup.qq.com' && init.method === 'POST'
        && /^\/v2\/(users|groups)\/[^/]+\/messages$/.test(url.pathname)) {
      sends.push({ path: url.pathname, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      const respond = nextSend;
      nextSend = undefined;
      return respond ? respond() : Response.json({ id: `sent-${sends.length}`, timestamp: 0 });
    }
    unexpected.push(`Unexpected HTTP ${init?.method} ${url.origin}${url.pathname}`);
    throw new Error('Network disabled in tests');
  });

  t.after(async () => {
    await Promise.all(transports.map(transport => transport.stop()));
    for (const client of ws.clients) client.terminate();
    await new Promise(resolve => ws.close(resolve));
    assert.deepEqual(unexpected, []);
  });

  return {
    handshakes, tokenRequests, sends, gatewayUrl,
    get connections() { return connections; },
    create(appId, options = {}) {
      const messages = [];
      const errors = [];
      const transport = createQqTransport({
        botId: `bot-${appId}`,
        getCredentials: () => ({ appId, appSecret: `test-secret-${appId}` }),
        onMessage: event => messages.push(event),
        onError: (error, context) => errors.push({ error, context }),
        ...options,
      });
      transports.push(transport);
      return { transport, messages, errors };
    },
    send(appId, type, data) { dispatch(bots.get(`QQBot test-token-${appId}`), type, data); },
    close(appId, code) { bots.get(`QQBot test-token-${appId}`).close(code); },
    nextSend(respond) { nextSend = respond; },
    nextDiscovery(respond) { nextDiscovery = respond; },
  };
}

function group(id, content, extra = {}) {
  return { id, group_openid: 'same-group', content, author: { member_openid: 'same-person' }, ...extra };
}

function direct(id, content, extra = {}) {
  return { id, content, author: { user_openid: 'same-person' }, ...extra };
}

test('imports the real npm release and its locked public protocol exports', async () => {
  const protocol = await import('@tencent-connect/qqbot-nodejs/protocol');
  const manifest = new URL('node_modules/@tencent-connect/qqbot-nodejs/package.json', import.meta.url);
  const { name, version } = JSON.parse(await readFile(manifest, 'utf8'));
  assert.equal(name, '@tencent-connect/qqbot-nodejs');
  assert.equal(version, '1.0.4');
  for (const name of ['GatewayConnection', 'TokenManager', 'ApiClient', 'ApiError', 'gatewayPath', 'messagePath']) {
    assert.equal(typeof protocol[name], 'function', name);
  }
});

test('two real SDK instances in the same mock group reply only from the addressed bot', async t => {
  const qq = await mockPlatform(t);
  const a = qq.create('101');
  const b = qq.create('202');
  await Promise.all([a.transport.start(), b.transport.start()]);
  assert.deepEqual(qq.tokenRequests.map(request => request.appId).sort(), ['101', '202']);
  assert.deepEqual(qq.handshakes.map(frame => frame.d.intents), [1 << 25, 1 << 25]);

  // Deliver the same room and source msg_id to both independent gateway connections.
  // The addressed app receives GROUP_AT, while the other receives ordinary GROUP.
  qq.send('101', 'GROUP_AT_MESSAGE_CREATE', group('same-msg-id', '<@!101>   给 A 的文本'));
  qq.send('202', 'GROUP_MESSAGE_CREATE', group('same-msg-id', '<@!101>   给 A 的文本'));
  qq.send('101', 'GROUP_MESSAGE_CREATE', group('next-group-id', '<@!202> 给 B 的文本', {
    mentions: [{ id: '202', is_you: false }],
  }));
  qq.send('202', 'GROUP_MESSAGE_CREATE', group('next-group-id', '<@!202> 给 B 的文本', {
    mentions: [{ id: '202', is_you: true }],
  }));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('dm-id', '  私聊  '));
  await until(() => a.messages.length >= 2 && b.messages.length >= 1, 'both text routes');
  assert.deepEqual(a.messages, [
    { botId: 'bot-101', appId: '101', kind: 'group', targetId: 'same-group', msgId: 'same-msg-id',
      senderId: 'same-person', text: '给 A 的文本' },
    { botId: 'bot-101', appId: '101', kind: 'c2c', targetId: 'same-person', msgId: 'dm-id',
      senderId: 'same-person', text: '私聊' },
  ]);
  assert.deepEqual(b.messages, [
    { botId: 'bot-202', appId: '202', kind: 'group', targetId: 'same-group', msgId: 'next-group-id',
      senderId: 'same-person', text: '给 B 的文本' },
  ]);
  await assert.rejects(b.transport.replyText(a.messages[0], 'wrong bot'), { code: 'invalid_reply' });
  await assert.rejects(a.transport.replyText({ ...a.messages[0], msgId: '' }, 'no fallback'), { code: 'invalid_reply' });
  assert.deepEqual(await b.transport.replyText(b.messages[0], 'B <tag> *literal*'), { messageId: 'sent-1' });
  await a.transport.replyText(a.messages[0], 'A 的群回复');
  await a.transport.replyText(a.messages[1], 'A 的私聊回复');
  assert.deepEqual(qq.sends, [
    { path: '/v2/groups/same-group/messages', auth: 'QQBot test-token-202',
      body: { msg_id: 'next-group-id', msg_seq: 1, msg_type: 0, content: 'B <tag> *literal*' } },
    { path: '/v2/groups/same-group/messages', auth: 'QQBot test-token-101',
      body: { msg_id: 'same-msg-id', msg_seq: 1, msg_type: 0, content: 'A 的群回复' } },
    { path: '/v2/users/same-person/messages', auth: 'QQBot test-token-101',
      body: { msg_id: 'dm-id', msg_seq: 1, msg_type: 0, content: 'A 的私聊回复' } },
  ]);
  await a.transport.stop();
  assert.equal(a.transport.status, 'stopped');
  assert.equal(b.transport.status, 'running');
  qq.send('202', 'GROUP_AT_MESSAGE_CREATE', group('after-a-stops', 'B stays online'));
  await until(() => b.messages.length === 2, 'B after A stops');
});

test('filters ordinary group, unverified mentions, bot senders, blank, attachments, and quotes', async t => {
  const qq = await mockPlatform(t);
  const { transport, messages, errors } = qq.create('101');
  await transport.start();
  qq.send('101', 'GROUP_MESSAGE_CREATE', group('plain', 'ordinary'));
  qq.send('101', 'GROUP_MESSAGE_CREATE', group('unverified', '<@!101> loud'));
  qq.send('101', 'GROUP_AT_MESSAGE_CREATE', group('mention-only', '<@!101> \n '));
  qq.send('101', 'GROUP_AT_MESSAGE_CREATE', group('tag-only', '<@other>'));
  qq.send('101', 'GROUP_AT_MESSAGE_CREATE', group('bot-sender', 'loop', {
    author: { member_openid: 'another-bot', bot: true },
  }));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('empty', '\t\n '));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('face-only', '<faceType=1,faceId="2",ext="{}">'));
  const attachments = [{ content_type: 'image/png', url: 'https://never-contact.invalid/image' }];
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('attachment', '', { attachments }));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('caption', 'caption', { attachments }));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('quoted', 'quoted', { message_type: 103 }));
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('bad-sender', 'wrong', { author: { user_openid: 'bad/route' } }));
  qq.send('101', 'AT_MESSAGE_CREATE', { id: 'guild', author: { id: 'guild-user' }, content: 'guild' });
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('end', 'end marker'));
  await until(() => messages.some(event => event.msgId === 'end'), 'trailing message');
  assert.deepEqual(messages.map(event => event.msgId), ['end']);
  assert.deepEqual(qq.sends, []);
  assert.deepEqual(errors, []);
});

test('send uncertainty, platform rejection and malformed success do not trigger a second POST', async t => {
  const qq = await mockPlatform(t);
  const { transport, messages } = qq.create('101');
  await transport.start();
  for (const [index, [respond, expected]] of [
    [() => { throw new Error('test-secret-101 must not escape'); }, { code: 'reply_unknown', httpStatus: 0 }],
    [() => Response.json({ code: 501, message: 'test-secret-101' }, { status: 403 }),
      { code: 'reply_rejected', httpStatus: 403, bizCode: 501 }],
    [() => Response.json({ ok: true }), { code: 'reply_unknown' }],
  ].entries()) {
    const msgId = `test-${index}`;
    qq.send('101', 'C2C_MESSAGE_CREATE', direct(msgId, 'test'));
    await until(() => messages.length === index + 1, msgId);
    qq.nextSend(respond);
    await assert.rejects(transport.replyText(messages[index], 'answer'), error => {
      for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value);
      assert.doesNotMatch(String(error), /test-secret/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(qq.sends.length, index + 1);
    assert.equal(qq.sends[index].body.msg_seq, 1);
    assert.equal(qq.sends[index].body.msg_id, msgId);
  }
});

test('SDK resumes transient reconnect; host gets replay for persistent deduplication', async t => {
  const qq = await mockPlatform(t);
  const { transport, messages, errors } = qq.create('101');
  const started = transport.start();
  assert.equal(transport.start(), started);
  await started;
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('redelivery', 'same input'));
  await until(() => messages.length === 1, 'first delivery');
  qq.close('101', 1001);
  await until(() => qq.handshakes.length >= 2, 'SDK resume');
  assert.deepEqual(qq.handshakes[1], {
    op: 6, d: { token: 'QQBot test-token-101', session_id: 'session-QQBot test-token-101', seq: 2 },
  });
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('redelivery', 'same input'));
  await until(() => messages.length === 2, 'replayed delivery');
  assert.deepEqual(messages[0], messages[1]);
  assert.deepEqual(qq.sends, []);
  assert.deepEqual(errors, []);
});

test('failed token, source and startup timeout are sanitized and stoppable', async t => {
  const qq = await mockPlatform(t, { autoReady: false });
  const invalid = qq.create('101', { getCredentials: () => ({ appId: '101', appSecret: 'invalid-secret' }) });
  await assert.rejects(invalid.transport.start(), { code: 'token_failed' });
  await invalid.transport.stop();
  assert.doesNotMatch(String(invalid.errors[0].error), /invalid-secret/);
  const missing = qq.create('202', { getCredentials: () => { throw new Error('private credentials'); } });
  await assert.rejects(missing.transport.start(), { code: 'credential_source_failed' });
  await missing.transport.stop();
  assert.doesNotMatch(String(missing.errors[0].error), /private credentials/);
  const timeout = qq.create('303', { startupTimeoutMs: 150 });
  await assert.rejects(timeout.transport.start(), { code: 'startup_timeout' });
  await timeout.transport.stop();
  assert.equal(timeout.transport.status, 'stopped');
});

test('stop during gateway discovery prevents the SDK opening a late connection', async t => {
  const qq = await mockPlatform(t);
  const { transport } = qq.create('101');
  let resolveDiscovery;
  qq.nextDiscovery(() => new Promise(resolve => { resolveDiscovery = resolve; }));
  const started = transport.start();
  const rejected = assert.rejects(started, { code: 'transport_stopped' });
  await until(() => typeof resolveDiscovery === 'function', 'gateway discovery');
  await transport.stop();
  resolveDiscovery(Response.json({ url: qq.gatewayUrl }));
  await rejected;
  await sleep(25);
  assert.equal(qq.connections, 0);
  assert.equal(transport.status, 'stopped');
  qq.nextDiscovery(undefined);
  await transport.start();
  assert.equal(transport.status, 'running');
});

test('fatal permission close transitions to stopped; host callback errors are sanitized', async t => {
  const qq = await mockPlatform(t);
  const { transport, errors } = qq.create('101', {
    onMessage: async () => { throw new Error('private message text'); },
  });
  await transport.start();
  qq.send('101', 'C2C_MESSAGE_CREATE', direct('host-error', 'input'));
  await until(() => errors.length === 1, 'callback error');
  assert.equal(errors[0].error.code, 'message_handler_failed');
  assert.deepEqual(errors[0].context, { botId: 'bot-101', phase: 'inbound' });
  assert.doesNotMatch(String(errors[0].error), /private message/);
  qq.close('101', 4914);
  await until(() => transport.status === 'stopped', 'fatal permission close');
  assert.equal(errors[1].error.code, 'gateway_unavailable');
  assert.equal(qq.handshakes.length, 1);
});

test('an unsolicited normal gateway close is observable and does not leave a stale running status', async t => {
  const qq = await mockPlatform(t);
  const { transport, errors } = qq.create('101');
  await transport.start();
  qq.close('101', 1000);
  await until(() => transport.status === 'stopped', 'normal gateway close');
  assert.equal(errors[0].error.code, 'gateway_unavailable');
  assert.equal(qq.handshakes.length, 1);
});
