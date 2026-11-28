import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { isAbsolute, join } from 'node:path';

const MAX_DISCOVERY_BYTES = 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DELIVERY_STATUS = new Set(['queued', 'starting', 'running', 'completed', 'failed', 'interrupted', 'cancelled']);

export function bridgeError(code, retryable = false) {
  return Object.assign(new Error(code), { code, retryable });
}

export function isLocalId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

async function readDiscoveryFile(path) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_DISCOVERY_BYTES + 1);
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_DISCOVERY_BYTES) throw bridgeError('openbot_invalid_discovery');
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_DISCOVERY_BYTES) throw bridgeError('openbot_invalid_discovery');
    return buffer.toString('utf8', 0, offset).trim();
  } finally {
    await file.close();
  }
}

async function discovery() {
  const appData = process.env.APPDATA;
  if (!appData || !isAbsolute(appData)) throw bridgeError('openbot_appdata_unavailable');
  const root = join(appData, 'OpenBot', 'automation');
  let url;
  let headers;
  try {
    url = await readDiscoveryFile(join(root, 'url'));
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(url);
    if (!match || Number(match[1]) > 65535) throw bridgeError('openbot_invalid_discovery');
    headers = await readDiscoveryFile(join(root, 'headers'));
    const authorization = /^Authorization: (Bearer [A-Za-z0-9_-]{16,256})$/.exec(headers);
    if (!authorization) throw bridgeError('openbot_invalid_discovery');
    return { port: Number(match[1]), authorization: authorization[1] };
  } catch (error) {
    if (error?.code === 'openbot_invalid_discovery') throw error;
    throw bridgeError('openbot_unavailable', true);
  }
}

async function localRequest(path, { body, expected = 200, signal } = {}) {
  const timeout = AbortSignal.timeout(4_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const { port, authorization } = await discovery();
  requestSignal.throwIfAborted();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = { Authorization: authorization, Accept: 'application/json' };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = request({
      hostname: '127.0.0.1', port, path, headers, agent: false,
      method: payload === undefined ? 'GET' : 'POST', signal: requestSignal,
    }, (res) => {
      const unavailable = () => reject(bridgeError('openbot_unavailable', true));
      res.on('error', unavailable);
      res.on('aborted', unavailable);
      const status = res.statusCode;
      if (status !== expected) {
        const retryable = status === 401 || status === 503 || status === 502;
        const code = status >= 300 && status < 400 ? 'openbot_redirect_refused' : `openbot_http_${status}`;
        reject(bridgeError(code, retryable));
        res.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          reject(bridgeError('openbot_invalid_response'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(bridgeError('openbot_invalid_response'));
        }
      });
    });
    req.on('error', () => reject(bridgeError('openbot_unavailable', true)));
    req.end(payload);
  });
}

export async function localAgents() {
  const agents = await localRequest('/v1/agents');
  if (!Array.isArray(agents)) throw bridgeError('openbot_invalid_agents');
  const ids = new Set();
  return agents.map((agent) => {
    if (!isLocalId(agent?.id) || typeof agent.name !== 'string' || !agent.name.trim() || ids.has(agent.id)) {
      throw bridgeError('openbot_invalid_agents');
    }
    ids.add(agent.id);
    return { id: agent.id, name: agent.name };
  });
}

export async function enqueueLocal(agentId, text, clientMessageId, signal) {
  if (!isLocalId(agentId)) throw bridgeError('invalid_agent_id');
  const result = await localRequest(`/v1/agents/${encodeURIComponent(agentId)}/messages`, {
    body: { text, clientMessageId }, expected: 202, signal,
  });
  if (!isLocalId(result?.messageId) || !Array.isArray(result.deliveries) || result.deliveries.length !== 1) {
    throw bridgeError('openbot_invalid_receipt');
  }
  const [delivery] = result.deliveries;
  if (!isLocalId(delivery?.id) || delivery.recipientAgentId !== agentId || !DELIVERY_STATUS.has(delivery.status)) {
    throw bridgeError('openbot_invalid_receipt');
  }
  return delivery.id;
}

export async function localDelivery(agentId, deliveryId, signal) {
  if (!isLocalId(agentId) || !isLocalId(deliveryId)) throw bridgeError('invalid_delivery_route');
  const result = await localRequest(`/v1/agents/${encodeURIComponent(agentId)}/deliveries/${encodeURIComponent(deliveryId)}`, { signal });
  if (result?.id !== deliveryId || (result.recipientAgentId !== undefined && result.recipientAgentId !== agentId)
      || (result.agentId !== undefined && result.agentId !== agentId) || !DELIVERY_STATUS.has(result.status)
      || (result.answer !== null && typeof result.answer !== 'string')) {
    throw bridgeError('openbot_invalid_delivery');
  }
  if (result.status === 'queued' || result.status === 'starting' || result.status === 'running') {
    return { pending: true, answer: null };
  }
  const answer = result.status === 'completed' && result.error == null && isLocalId(result.turnId) ? result.answer : null;
  return { pending: false, answer };
}
