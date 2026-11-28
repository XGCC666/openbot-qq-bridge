const element = (id) => document.getElementById(id);
const statuses = {
  disabled: '已停用', paused: '已停用', stopped: '已停止', starting: '正在启动', connecting: '正在连接',
  connected: '已连接', ready: '已连接', reconnecting: '正在重连', disconnected: '连接已断开', offline: '离线',
  credential_missing: '缺少 AppSecret', credential_unreadable: '密钥不可读', error: '连接异常',
  failed: '连接失败', unknown: '状态未知',
};
const statusTones = {
  connected: 'online', ready: 'online', starting: 'working', connecting: 'working', reconnecting: 'working',
  disconnected: 'warning', offline: 'warning', error: 'warning', failed: 'warning',
  credential_missing: 'warning', credential_unreadable: 'warning',
};

const tabList = document.querySelector('.platform-tabs');
const tabs = Array.from(tabList.querySelectorAll('[role="tab"]'));
const narrowLayout = matchMedia('(max-width: 650px)');

function updateTabOrientation() {
  tabList.setAttribute('aria-orientation', narrowLayout.matches ? 'horizontal' : 'vertical');
}

function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    element(tab.getAttribute('aria-controls')).hidden = !active;
  }
}

updateTabOrientation();
narrowLayout.addEventListener('change', updateTabOrientation);
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const previous = narrowLayout.matches ? 'ArrowLeft' : 'ArrowUp';
    const next = narrowLayout.matches ? 'ArrowRight' : 'ArrowDown';
    const target = {
      [previous]: (index + tabs.length - 1) % tabs.length,
      [next]: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (!Number.isInteger(target)) return;
    event.preventDefault();
    selectTab(tabs[target]);
    tabs[target].focus();
  });
}

let token;
let bots = [];
let agents = [];
let vaultConfigured = false;
let pending = false;
let sequence = 0;
let lastBotView = '';
let confirmation;

function text(id, value) {
  const node = element(id);
  node.textContent = value;
  node.hidden = !value;
}

function sessionEnded(message) {
  token = undefined;
  element('workspace').hidden = true;
  element('refresh').disabled = true;
  element('session').classList.add('is-warning');
  if (element('confirm').open) element('confirm').close();
  text('notice', '');
  text('error', '');
  text('session', message);
}

async function request(path, body) {
  const requestHeaders = { 'X-Bridge-Request': '1' };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  const result = await response.json();
  if (response.ok) return result;
  if (response.status === 401) sessionEnded(result.message);
  throw new Error(result.message);
}

const create = (tag, content) => {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  return node;
};

function button(label, action, className) {
  const node = create('button', label);
  node.type = 'button';
  if (className) node.className = className;
  node.addEventListener('click', () => { if (!pending) action(); });
  return node;
}

function updateBindFields() {
  const select = element('agents');
  const available = agents.filter(({ id }) => !bots.some((bot) => bot.agentId === id));
  const snapshot = JSON.stringify(available);
  if (select.dataset.agents !== snapshot) {
    const previous = select.value;
    const blank = create('option', '选择一个已有 Agent');
    blank.value = '';
    select.replaceChildren(blank, ...available.map(({ id, name }) => {
      const option = create('option', name);
      option.value = id;
      return option;
    }));
    select.value = available.some(({ id }) => id === previous) ? previous : '';
    select.dataset.agents = snapshot;
  }
  element('bind-fields').disabled = pending || !available.length;
  element('vault-choice').hidden = !vaultConfigured;
  const useVault = vaultConfigured && element('vault').checked;
  element('secret-field').hidden = useVault;
  element('secret').disabled = useVault;
  element('secret').required = !useVault;
}

function routeName({ kind, targetId, senderId }) {
  return kind === 'group' ? `群 OpenID ${targetId} · 成员 OpenID ${senderId}` : `单聊 OpenID ${senderId}`;
}

function authorizationList(bot, routes, mayAllow) {
  const section = create('div');
  section.className = 'authorization';
  const heading = create('div');
  heading.className = 'section-heading';
  const count = create('span', String(routes.length));
  count.className = mayAllow && routes.length ? 'count attention' : 'count';
  heading.append(create('h5', mayAllow ? '等待批准' : '已授权'), count);
  section.append(heading);
  if (!routes.length) {
    section.append(create('p', mayAllow ? '没有最近待批准的请求。' : '尚未授权任何发送者。'));
    return section;
  }
  const list = create('ul');
  const label = mayAllow ? '批准' : '撤销';
  for (const [index, route] of routes.entries()) {
    const row = create('li');
    const identifiers = create('dl');
    identifiers.id = `sender-${bot.appId}-${mayAllow ? 'pending' : 'allowed'}-${index}`;
    const fields = route.kind === 'group'
      ? [['群 OpenID', route.targetId], ['成员 OpenID', route.senderId]]
      : [['单聊 OpenID', route.senderId]];
    for (const [name, value] of fields) {
      const field = create('div');
      const identifier = create('dd');
      identifier.append(create('code', value));
      field.append(create('dt', name), identifier);
      identifiers.append(field);
    }
    const manage = button(label, () => confirmAction(`${label}这个发送者？`, routeName(route),
      () => act(`/api/${mayAllow ? 'allow' : 'revoke'}`, { appId: bot.appId, ...route }, `已${label}发送者。`),
      { label }), mayAllow ? 'approve' : 'quiet');
    manage.setAttribute('aria-describedby', identifiers.id);
    manage.dataset.control = `${label}:${route.kind}:${route.targetId}:${route.senderId}`;
    row.append(identifiers, manage);
    list.append(row);
  }
  section.append(list);
  return section;
}

function render() {
  updateBindFields();
  element('empty').hidden = bots.length !== 0;
  text('bot-count', `${bots.length} 只`);
  const view = JSON.stringify([bots, agents]);
  if (view === lastBotView) return;
  lastBotView = view;
  const active = document.activeElement;
  const focusedBot = active.closest('#bots article');
  const cards = bots.map((bot) => {
    const { appId, agentId } = bot;
    const card = create('article');
    card.className = 'card bot';
    card.dataset.appId = appId;
    const top = create('div');
    top.className = 'bot-header';
    const title = create('div');
    const botName = create('h4', `QQ Bot ${appId}`);
    botName.tabIndex = -1;
    const agent = create('p', '绑定助手：');
    agent.append(create('strong', agents.find(({ id }) => id === agentId)?.name ?? agentId));
    title.append(botName, agent);
    const status = create('span', statuses[bot.status] ?? statuses.unknown);
    status.className = 'status';
    status.dataset.tone = statusTones[bot.status] ?? 'neutral';
    top.append(title, status);
    const actions = create('div');
    actions.className = 'actions bot-actions';
    const toggle = bot.enabled ? '停用' : '启用';
    const toggleButton = button(toggle, () => act('/api/enabled', { appId, enabled: !bot.enabled },
      `已${toggle}。请查看当前连接状态。`), bot.enabled ? undefined : 'primary');
    const rotate = button('更换 AppSecret', () => confirmAction('换用新的 AppSecret', '输入新密钥后，请手动启用 Bot。',
      (appSecret) => act('/api/credentials', { appId, appSecret }, '密钥已安全保存。'), { needsSecret: true, label: '保存密钥' }), 'quiet');
    const remove = button('移除', () => confirmAction('移除这个绑定？', '这会移除桥接绑定、本地密钥副本和发送者授权，不删除 OpenBot 的 Agent，也不改动专用导入目录。',
      () => act('/api/remove', { appId }, '已移除绑定。'), { danger: true, label: '移除绑定' }), 'danger remove');
    toggleButton.dataset.control = 'toggle';
    rotate.dataset.control = 'rotate';
    remove.dataset.control = 'remove';
    rotate.disabled = bot.enabled;
    if (bot.enabled) rotate.title = '请先停用 Bot';
    actions.append(toggleButton, rotate, remove);

    const authorizations = create('div');
    authorizations.className = 'authorization-grid';
    authorizations.append(authorizationList(bot, bot.pending, true), authorizationList(bot, bot.allowed, false));
    card.append(top, actions, authorizations);
    return card;
  });
  element('bots').replaceChildren(...cards);
  if (focusedBot) {
    const card = cards.find((item) => item.dataset.appId === focusedBot.dataset.appId);
    const control = Array.from(card?.querySelectorAll('[data-control]:enabled') ?? [])
      .find((item) => item.dataset.control === active.dataset.control);
    (control ?? card?.querySelector('h4') ?? element('bots-title')).focus({ preventScroll: Boolean(control) });
  }
}

function confirmAction(title, description, action, { needsSecret = false, danger = false, label = '确认' } = {}) {
  const dialog = element('confirm');
  if (dialog.open) return;
  text('confirm-title', title);
  text('confirm-text', description);
  element('confirm-secret-field').hidden = !needsSecret;
  element('confirm-secret').value = '';
  element('confirm-ok').disabled = needsSecret;
  element('confirm-ok').textContent = label;
  element('confirm-ok').className = danger ? 'danger-fill' : 'primary';
  confirmation = action;
  dialog.showModal();
}

element('confirm-secret').addEventListener('input', () => {
  element('confirm-ok').disabled = !/^[\x21-\x7E]{1,256}$/.test(element('confirm-secret').value);
});
element('confirm-cancel').addEventListener('click', () => element('confirm').close());
element('confirm-ok').addEventListener('click', () => {
  const action = confirmation;
  const secret = element('confirm-secret').value;
  element('confirm').close();
  action?.(secret);
});
element('confirm').addEventListener('close', () => {
  if (element('confirm').open) return;
  element('confirm-secret').value = '';
  confirmation = undefined;
});

async function refresh(includeAgents) {
  if (!token || pending) return;
  const operation = ++sequence;
  const readState = request('/api/state');
  const readAgents = includeAgents ? request('/api/agents') : Promise.resolve({ agents });
  const [state, people] = await Promise.allSettled([readState, readAgents]);
  if (!token || operation !== sequence) return;
  if (state.status === 'fulfilled') {
    bots = state.value.bots;
    vaultConfigured = state.value.vaultConfigured;
    element('workspace').hidden = false;
    text('session', '');
    if (includeAgents) text('error', '');
  } else {
    text('error', state.reason.message);
  }
  if (includeAgents) {
    agents = people.status === 'fulfilled' ? people.value.agents : [];
    text('agent-state', people.status === 'fulfilled' ? (agents.length ? '' : '没有可绑定的 Agent。') : people.reason.message);
  }
  render();
}

async function act(path, body, message) {
  if (!token || pending) return;
  pending = true;
  ++sequence;
  updateBindFields();
  element('refresh').disabled = true;
  text('error', '');
  text('notice', '正在处理…');
  try {
    bots = (await request(path, body)).bots;
    text('notice', message);
    if (path === '/api/bind') element('bind').reset();
  } catch (error) {
    text('notice', '');
    if (token) text('error', error.message);
  } finally {
    pending = false;
    if (token) {
      element('refresh').disabled = false;
      render();
    }
  }
}

element('vault').addEventListener('change', () => {
  element('secret').value = '';
  updateBindFields();
});
element('bind').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!token || pending) return;
  const appId = element('app-id').value;
  const agentId = element('agents').value;
  const body = { appId, agentId };
  if (!element('vault').checked) body.appSecret = element('secret').value;
  element('secret').value = '';
  void act('/api/bind', body, '绑定已保存。启用后才会连接 QQ。');
});
element('refresh').addEventListener('click', () => void refresh(true));

try {
  const ticket = location.hash.slice(1);
  if (location.hash) history.replaceState(null, '', '/');
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error('请从本机启动器打开管理页。');
  ({ token } = await request('/api/session', { ticket }));
  element('refresh').disabled = false;
  await refresh(true);
  setInterval(() => { if (!document.hidden && token) void refresh(false); }, 4000);
} catch (error) {
  sessionEnded(error.message);
}
