import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAppId, isSecret } from './credentials.mjs';

const browserHeader = 'x-bridge-request';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const sessionAge = 12 * 60 * 60 * 1000;
const launchAge = 90 * 1000;
const maxSessions = 32;
const maxLaunches = 32;
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

const publicErrors = new Map([
  ['bot_not_found', [404, '找不到这只机器人。']],
  ['agent_not_found', [409, '该 Agent 当前不可用。请刷新列表并检查 OpenBot 的 Local scripts 设置。']],
  ['binding_conflict', [409, '这个 AppID 或 Agent 已有绑定。要换绑，请停用并移除旧绑定。']],
  ['conversation_conflict', [409, '每只 Bot 只允许一个会话。切换前请先撤销原会话的全部授权。']],
  ['sender_not_pending', [409, '这条待授权记录已失效。请让发送者重新私聊或在群里 @ Bot。']],
  ['credential_missing', [409, '没有找到这只 Bot 的密钥，请录入 AppSecret 或检查专用导入目录。']],
  ['credential_unreadable', [409, '这只 Bot 的密钥无法读取，请检查它是否由当前 Windows 用户保存。']],
  ['credential_write_failed', [500, '密钥未能安全保存；没有使用明文存储。']],
  ['disable_before_rotation', [409, '更换 AppSecret 前，请先停用这只 Bot。']],
  ['openbot_unavailable', [503, '未能连接 OpenBot。请启动官方客户端并检查 Local scripts。']],
  ['openbot_invalid_discovery', [503, 'OpenBot 的 Local scripts 接口信息无效。']],
  ['openbot_appdata_unavailable', [503, '找不到本机 OpenBot 数据目录。']],
  ['openbot_http_401', [503, 'OpenBot 不接受本机脚本授权。请检查设置并刷新。']],
  ['openbot_http_403', [503, 'OpenBot 拒绝了本机脚本请求。请检查 Local scripts 设置。']],
  ['openbot_http_503', [503, 'OpenBot 的 Local scripts 暂时不可用。']],
]);

class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const reject = (status, code, message) => new RequestError(status, code, message);
const invalid = () => reject(400, 'invalid_request', '请求参数无效。');
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(value);
const isQqId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const newToken = () => randomBytes(32).toString('base64url');
const digest = (token) => createHash('sha256').update(token).digest('base64url');
export const launchProof = (secret, value) => createHmac('sha256', secret).update(value).digest('base64url');

export function matchesProof(actual, expected) {
  return typeof actual === 'string' && tokenPattern.test(actual) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function objectWithKeys(body, ...fields) {
  return body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).length === fields.length && fields.every((field) => Object.hasOwn(body, field));
}

function routeInput(body) {
  if (!objectWithKeys(body, 'appId', 'kind', 'targetId', 'senderId') || !isAppId(body.appId) ||
      !isQqId(body.targetId) || !isQqId(body.senderId) || !['c2c', 'group'].includes(body.kind) ||
      (body.kind === 'c2c' && body.senderId !== body.targetId)) throw invalid();
  return { appId: body.appId, kind: body.kind, targetId: body.targetId, senderId: body.senderId };
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw reject(415, 'unsupported_type', '只接受 JSON 请求。');
  }
  const limit = 4096;
  if (Number(req.headers['content-length']) > limit) throw reject(413, 'request_too_large', '请求太大。');
  const chunks = [];
  let length = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > limit) throw reject(413, 'request_too_large', '请求太大。');
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw invalid();
  }
}

function send(res, status, content, type = 'application/json; charset=utf-8') {
  const bytes = type.startsWith('application/json') ? JSON.stringify(content) : content;
  res.writeHead(status, { ...headers, 'Content-Type': type });
  res.end(bytes);
}

function sendError(res, error) {
  if (res.destroyed || res.headersSent) return;
  const info = publicErrors.get(error?.code);
  if (info) {
    send(res, info[0], { code: error.code, message: info[1] });
  } else if (error instanceof RequestError) {
    send(res, error.status, { code: error.code, message: error.message });
  } else {
    send(res, 500, { code: 'operation_failed', message: '操作未能完成。请刷新后核对状态再试。' });
  }
}

const forbidden = () => reject(403, 'forbidden', '只接受本机管理页发出的请求。');

function bearer(req) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
}

function publicRoute(route) {
  return { kind: route.kind, targetId: route.targetId, senderId: route.senderId };
}

function publicSnapshot(state) {
  return {
    bots: state.bots.map((bot) => ({
      appId: bot.appId,
      agentId: bot.agentId,
      enabled: bot.enabled === true,
      status: connectionStatuses.has(bot.status) ? bot.status : 'unknown',
      allowed: bot.allowed.map(publicRoute),
      pending: bot.pending.map(publicRoute),
    })),
  };
}

const connectionStatuses = new Set([
  'disabled', 'paused', 'starting', 'connecting', 'connected', 'reconnecting', 'disconnected', 'offline', 'ready',
  'credential_missing', 'credential_unreadable', 'error', 'failed', 'stopped',
]);

export async function createManagerHttp({ bridge, credentials, launchSecret, vaultConfigured = false, now = Date.now }) {
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ].map(async ([route, file, mime]) => [route, { mime, bytes: await readFile(new URL(`./web/${file}`, import.meta.url)) }])));
  const launches = new Map();
  const sessions = new Map();
  const reopenRequests = new Map();
  let origin;
  let waiting = 0;
  let mutations = Promise.resolve();

  function addToken(store, age, maximum) {
    const time = now();
    for (const [id, expires] of store) if (expires <= time) store.delete(id);
    if (store.size >= maximum) store.delete(store.keys().next().value);
    const token = newToken();
    store.set(digest(token), time + age);
    return token;
  }

  function authorize(store, token, consume = false) {
    if (!token || !tokenPattern.test(token)) return false;
    const id = digest(token);
    const expires = store.get(id);
    if (consume || expires <= now()) store.delete(id);
    return expires > now();
  }

  function issueLaunch() {
    if (!origin) throw new Error('manager_not_listening');
    return `${origin}/#${addToken(launches, launchAge, maxLaunches)}`;
  }

  function inOrder(action) {
    if (waiting >= 8) throw reject(429, 'too_many_requests', '操作过多，请稍候。');
    ++waiting;
    const run = mutations.then(action);
    mutations = run.catch(() => undefined).finally(() => { --waiting; });
    return run;
  }

  async function requireCredentials(appId) {
    try {
      await credentials.getCredentials(appId);
    } catch (error) {
      if (error?.code === 'credential_missing') throw error;
      throw Object.assign(new Error(), { code: 'credential_unreadable' });
    }
  }

  async function saveCredentials(appId, secret) {
    try {
      await credentials.save(appId, secret);
    } catch {
      throw Object.assign(new Error(), { code: 'credential_write_failed' });
    }
  }

  async function apply(path, body) {
    if (!isAppId(body?.appId)) throw invalid();
    const { appId } = body;
    switch (path) {
      case '/api/bind': {
        const manual = objectWithKeys(body, 'appId', 'agentId', 'appSecret') && isSecret(body.appSecret);
        const reference = objectWithKeys(body, 'appId', 'agentId');
        if ((!manual && !reference) || !isId(body.agentId)) throw invalid();
        const matching = (await bridge.snapshot()).bots.find((bot) => bot.appId === appId || bot.agentId === body.agentId);
        if (matching) throw Object.assign(new Error(), { code: 'binding_conflict' });
        if (manual) await saveCredentials(appId, body.appSecret);
        else await requireCredentials(appId);
        try {
          await bridge.bind({ appId, agentId: body.agentId });
        } catch (error) {
          if (manual && !(await bridge.snapshot()).bots.some((bot) => bot.appId === appId)) await credentials.remove(appId);
          throw error;
        }
        break;
      }
      case '/api/enabled':
        if (!objectWithKeys(body, 'appId', 'enabled') || typeof body.enabled !== 'boolean') throw invalid();
        if (body.enabled) await requireCredentials(appId);
        await bridge.setEnabled({ appId, enabled: body.enabled });
        break;
      case '/api/remove':
        if (!objectWithKeys(body, 'appId')) throw invalid();
        await bridge.remove({ appId });
        await credentials.remove(appId);
        break;
      case '/api/credentials': {
        if (!objectWithKeys(body, 'appId', 'appSecret') || !isSecret(body.appSecret)) throw invalid();
        const bot = (await bridge.snapshot()).bots.find((item) => item.appId === appId);
        if (!bot) throw Object.assign(new Error(), { code: 'bot_not_found' });
        if (bot.enabled) throw Object.assign(new Error(), { code: 'disable_before_rotation' });
        await saveCredentials(appId, body.appSecret);
        break;
      }
      case '/api/allow':
        await bridge.allow(routeInput(body));
        break;
      case '/api/revoke':
        await bridge.revoke(routeInput(body));
        break;
      default:
        throw reject(404, 'not_found', '找不到这个页面。');
    }
    return publicSnapshot(await bridge.snapshot());
  }

  const actions = new Set(['/api/bind', '/api/enabled', '/api/remove', '/api/credentials', '/api/allow', '/api/revoke']);
  async function handle(req, res) {
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== origin?.slice('http://'.length) ||
        req.headersDistinct.host?.length !== 1 || (req.headersDistinct.origin?.length ?? 0) > 1 ||
        req.headers.forwarded !== undefined || req.headers['x-forwarded-host'] !== undefined ||
        req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) throw forbidden();

    if (req.url === '/api/launch') {
      if (req.method !== 'POST') throw reject(405, 'method_not_allowed', '请求方法不支持。');
      const nonce = req.headers['x-bridge-nonce'];
      const time = req.headers['x-bridge-time'];
      const currentTime = now();
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
          req.headers['content-length'] !== '0' || typeof nonce !== 'string' || !tokenPattern.test(nonce) ||
          typeof time !== 'string' || !/^\d{13}$/.test(time) || Math.abs(currentTime - Number(time)) > 15000 ||
          !matchesProof(bearer(req), launchProof(launchSecret, `reopen:${time}:${nonce}`))) throw forbidden();
      for (const [id, expires] of reopenRequests) if (expires < currentTime) reopenRequests.delete(id);
      if (reopenRequests.has(nonce) || reopenRequests.size >= 64) throw forbidden();
      reopenRequests.set(nonce, Number(time) + 15000);
      const url = issueLaunch();
      send(res, 200, { url, proof: launchProof(launchSecret, `opened:${nonce}:${url}`) });
      return;
    }

    const asset = assets.get(req.url);
    if (asset && req.method === 'GET') {
      send(res, 200, asset.bytes, asset.mime);
      return;
    }
    if (!req.url?.startsWith('/api/')) throw reject(404, 'not_found', '找不到这个页面。');
    if (req.headers[browserHeader] !== '1' || (req.method === 'POST' && req.headers.origin !== origin) ||
        (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')) throw forbidden();

    if (req.url === '/api/session' && req.method === 'POST') {
      const body = await readJson(req);
      if (!objectWithKeys(body, 'ticket') || typeof body.ticket !== 'string' || !authorize(launches, body.ticket, true)) {
        throw reject(401, 'bootstrap_invalid', '打开链接已过期或已使用，请重新运行启动器。');
      }
      send(res, 200, { token: addToken(sessions, sessionAge, maxSessions) });
      return;
    }
    if (!authorize(sessions, bearer(req))) throw reject(401, 'session_required', '管理会话已结束，请重新运行启动器。');
    if (req.method === 'GET' && req.url === '/api/state') {
      send(res, 200, { ...publicSnapshot(await bridge.snapshot()), vaultConfigured });
    } else if (req.method === 'GET' && req.url === '/api/agents') {
      const agents = (await bridge.listAgents()).map(({ id, name }) => ({ id, name }));
      send(res, 200, { agents });
    } else if (req.method === 'POST' && actions.has(req.url)) {
      const body = await readJson(req);
      send(res, 200, await inOrder(() => apply(req.url, body)));
    } else {
      throw reject(404, 'not_found', '找不到这个页面。');
    }
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000, keepAliveTimeout: 3000, maxHeaderSize: 8192 }, (req, res) => {
    void handle(req, res).catch((error) => sendError(res, error));
  });
  server.maxConnections = 24;
  server.on('checkContinue', (_req, res) => sendError(res, forbidden()));
  server.on('clientError', (_error, socket) => socket.destroy());

  return {
    async listen(port) {
      await new Promise((resolve, rejectListen) => {
        server.once('error', rejectListen);
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          server.off('error', rejectListen);
          origin = `http://127.0.0.1:${server.address().port}`;
          resolve();
        });
      });
      return origin;
    },
    issueLaunch,
    async close() {
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      await mutations;
    },
  };
}
