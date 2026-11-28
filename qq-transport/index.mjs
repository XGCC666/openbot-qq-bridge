import {
  ApiClient, ApiError, GatewayConnection, GatewayEvent,
  TokenManager, gatewayPath, messagePath,
} from '@tencent-connect/qqbot-nodejs/protocol';

// SDK v1.0.4 FULL_INTENTS also requests guild, direct-guild and interaction events.
const GROUP_AND_C2C_INTENT = 1 << 25;
const REPLY_SEQUENCE = 1;

const ERROR_MESSAGES = {
  credential_source_failed: 'The host did not provide valid QQ bot credentials.',
  token_failed: 'QQ access token could not be obtained.',
  gateway_discovery_failed: 'The QQ gateway address could not be obtained.',
  gateway_error: 'The QQ gateway reported a connection error.',
  gateway_unavailable: 'The QQ gateway stopped reconnecting or refused the connection.',
  startup_timeout: 'The QQ gateway did not become ready before the startup timeout.',
  transport_stopped: 'The QQ transport is stopped or stopping.',
  message_handler_failed: 'The host failed to handle a QQ message.',
  invalid_reply: 'A passive reply needs text and an event belonging to this QQ bot.',
  reply_rejected: 'QQ rejected the passive reply.',
  reply_unknown: 'The outcome of the passive QQ reply is unknown.',
};

function transportError(code, details = {}) {
  return Object.assign(new Error(ERROR_MESSAGES[code]), { code, ...details });
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOpenId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
}

function stripSelfMentions(content, mentions, appId) {
  const selfIds = new Set([appId]);
  for (const mention of mentions) {
    for (const id of [mention.id, mention.user_openid, mention.member_openid]) {
      if (nonempty(id)) selfIds.add(id);
    }
  }
  return content.replace(/<@!?([^<>\s]+)>[ \t]*/gu,
    (marker, id) => selfIds.has(id) ? '' : marker);
}

function asTextEvent(raw, botId, appId) {
  if (!raw || !nonempty(raw.content) || !nonempty(raw.messageId) || !isOpenId(raw.senderId)
      || raw.senderIsBot === true || raw.raw?.author?.bot === true) return null;
  if (raw.attachments?.length || raw.refMsgIdx || raw.msgType === 103
      || (Array.isArray(raw.msgElements) && raw.msgElements.some(element => element?.attachments?.length))) return null;

  let targetId = raw.senderId;
  let content = raw.content;
  if (raw.kind === 'group') {
    const selfMentions = Array.isArray(raw.mentions) ? raw.mentions.filter(mention => mention?.is_you === true) : [];
    if (raw.rawEventType !== GatewayEvent.GROUP_AT_MESSAGE_CREATE
        && !(raw.rawEventType === GatewayEvent.GROUP_MESSAGE_CREATE && selfMentions.length)) return null;
    targetId = raw.groupOpenid;
    if (!isOpenId(targetId)) return null;
    content = stripSelfMentions(content, selfMentions, appId);
  } else if (raw.kind !== 'c2c' || raw.rawEventType !== GatewayEvent.C2C_MESSAGE_CREATE) {
    return null;
  }

  const text = content.trim();
  if (!text.replace(/<@!?[^<>\s]+>|<faceType=\d+,faceId="[^"]*",ext="[^"]*">/gu, '').trim()) return null;
  return Object.freeze({
    botId, appId, kind: raw.kind, targetId, msgId: raw.messageId, senderId: raw.senderId,
    text, ...(nonempty(raw.timestamp) ? { timestamp: raw.timestamp } : {}),
  });
}

function replyError(error) {
  if (!(error instanceof ApiError)) return transportError('reply_unknown');
  const { httpStatus, bizCode } = error;
  const code = httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408
    ? 'reply_rejected' : 'reply_unknown';
  return transportError(code, {
    httpStatus,
    ...(Number.isSafeInteger(bizCode) ? { bizCode } : {}),
  });
}

/** A separate QQ WebSocket connection, token manager and route for one bot. */
export function createQqTransport({ botId, getCredentials, onMessage, onError, startupTimeoutMs = 20_000 }) {
  if (!nonempty(botId) || botId !== botId.trim()
      || typeof getCredentials !== 'function' || typeof onMessage !== 'function'
      || (onError !== undefined && typeof onError !== 'function')) {
    throw new TypeError('A stable botId, getCredentials and onMessage are required; onError is optional.');
  }
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 2 ** 31 - 1) {
    throw new RangeError('startupTimeoutMs must be between 1 and 2147483647.');
  }

  let active;
  let closing;

  function report(error, phase) {
    // Never relay the SDK's raw messages, response bodies, tokens or credentials.
    if (onError) {
      Promise.resolve().then(() => onError(error, { botId, phase })).catch(() => {});
    }
  }

  function assertActive(run) {
    if (active !== run) throw transportError('transport_stopped');
  }

  function end(run, error = transportError('transport_stopped')) {
    if (active !== run) return;
    active = undefined;
    clearTimeout(run.timer);
    run.reject(error);
    // The SDK opens a socket immediately after awaiting its discovery callback.
    // Let that microtask finish before its abort handler closes the socket.
    closing = new Promise(resolve => setImmediate(() => {
      run.abort.abort();
      resolve();
    })).finally(() => { closing = undefined; });
  }

  function fail(run, error, phase) {
    if (active !== run) return;
    end(run, error);
    report(error, phase);
  }

  async function connect(run) {
    let credentials;
    try {
      credentials = await getCredentials();
      if (!nonempty(credentials?.appId) || !nonempty(credentials?.appSecret)) throw new TypeError();
    } catch {
      fail(run, transportError('credential_source_failed'), 'startup');
      return;
    }
    if (active !== run) return;

    const appId = credentials.appId.trim();
    const appSecret = credentials.appSecret;
    const tokens = new TokenManager();
    const api = new ApiClient();
    async function getAccessToken() {
      assertActive(run);
      let token;
      try {
        token = await tokens.getAccessToken(appId, appSecret);
      } catch {
        throw transportError('token_failed');
      }
      assertActive(run);
      return token;
    }

    try {
      await getAccessToken();
    } catch (error) {
      fail(run, error, 'startup');
      return;
    }
    if (active !== run) return;
    Object.assign(run, { appId, api, getAccessToken });

    const ready = () => {
      if (active !== run || run.ready) return;
      clearTimeout(run.timer);
      run.ready = true;
      run.resolve();
    };
    const gateway = new GatewayConnection({
      account: { accountId: botId, appId, clientSecret: appSecret, markdownSupport: false },
      abortSignal: run.abort.signal,
      intents: GROUP_AND_C2C_INTENT,
      getAccessToken,
      clearTokenCache: () => tokens.clearCache(appId),
      async getGatewayUrl(token) {
        assertActive(run);
        try {
          const result = await api.request(token, 'GET', gatewayPath());
          if (nonempty(result?.url)) {
            assertActive(run);
            return result.url;
          }
        } catch {
          // Report a fixed diagnostic below; the SDK owns the next connection attempt.
        }
        const error = transportError('gateway_discovery_failed');
        if (active === run) report(error, 'gateway');
        throw error;
      },
      onReady: ready,
      onResumed: ready,
      onError: () => {
        if (active === run) report(transportError('gateway_error'), 'gateway');
      },
      log: {
        info(message) {
          if (message.startsWith(`[${botId}] WebSocket closed: 1000 `)) {
            fail(run, transportError('gateway_unavailable'), 'gateway');
          }
        },
        error(message) {
          // v1.0.4 only reports non-recoverable permission/exhaustion through its logger.
          if (message === `[${botId}] Max reconnect attempts reached or aborted`
              || (message.startsWith(`[${botId}] Bot is `) && message.endsWith('Please contact QQ platform.'))) {
            fail(run, transportError('gateway_unavailable'), 'gateway');
          }
        },
      },
      async onMessage(raw) {
        if (active !== run || !run.ready) return;
        try {
          const event = asTextEvent(raw, botId, appId);
          if (event) await onMessage(event);
        } catch {
          if (active === run) report(transportError('message_handler_failed'), 'inbound');
        }
      },
    });

    await gateway.start();
    fail(run, transportError('gateway_unavailable'), 'gateway');
  }

  function start() {
    if (active) return active.started;
    if (closing) return Promise.reject(transportError('transport_stopped'));
    const run = { abort: new AbortController(), ready: false };
    run.started = new Promise((resolve, reject) => Object.assign(run, { resolve, reject }));
    active = run;
    run.timer = setTimeout(() => fail(run, transportError('startup_timeout'), 'startup'), startupTimeoutMs);
    connect(run).catch(() => fail(run, transportError('gateway_error'), 'gateway'));
    return run.started;
  }

  async function stop() {
    if (active) end(active);
    await closing;
  }

  async function replyText(event, text) {
    const run = active;
    if (!run?.ready) throw transportError('transport_stopped');
    const { botId: sourceBotId, appId, kind, targetId, msgId } = event ?? {};
    if (sourceBotId !== botId || appId !== run.appId || !['c2c', 'group'].includes(kind)
        || !isOpenId(targetId) || !nonempty(msgId) || !nonempty(text)) {
      throw transportError('invalid_reply');
    }
    const token = await run.getAccessToken();
    assertActive(run);
    try {
      const receipt = await run.api.request(token, 'POST', messagePath(kind, targetId), {
        msg_id: msgId,
        msg_seq: REPLY_SEQUENCE,
        msg_type: 0,
        content: text,
      });
      if (nonempty(receipt?.id)) return { messageId: receipt.id };
    } catch (error) {
      throw replyError(error);
    }
    throw transportError('reply_unknown');
  }

  return Object.freeze({
    botId, start, stop, replyText,
    get status() {
      if (closing) return 'stopping';
      if (!active) return 'stopped';
      return active.ready ? 'running' : 'starting';
    },
  });
}
