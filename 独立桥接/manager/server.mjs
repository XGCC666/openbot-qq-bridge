import { spawn } from 'node:child_process';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { atomicWrite, createCredentialStore, readSmallFile, windowsCipher } from './credentials.mjs';
import { createManagerHttp, launchProof, matchesProof, newToken } from './http.mjs';

const HELP = `用法：node server.mjs [--data-dir <目录>] [--vault <专用密钥目录>] [--port <0-65535>] [--no-open]
默认将数据保存在 Windows 本地应用数据下的 OpenBotQQBridge，端口由系统分配。
再次用同一数据目录启动会打开同一个管理实例。--no-open 可只启动且不打开浏览器。`;

function optionsFromArgs(args) {
  const options = {
    dataDir: defaultDataDir(),
    port: 0,
    open: true,
  };
  const seen = new Set();
  for (let i = 0; i < args.length; ++i) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error('invalid_options');
    seen.add(flag);
    if (flag === '--no-open') {
      options.open = false;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('invalid_options');
    if (flag === '--data-dir') options.dataDir = resolve(value);
    else if (flag === '--vault') options.vault = resolve(value);
    else if (flag === '--port' && /^\d{1,5}$/.test(value) && Number(value) <= 65535) options.port = Number(value);
    else throw new Error('invalid_options');
  }
  if (options.vault?.toLowerCase() === join(options.dataDir, 'credentials').toLowerCase()) throw new Error('invalid_options');
  return options;
}

function acquireInstance(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'manager-lock.sqlite'), { timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
}

async function openBrowser(url) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
  await new Promise((resolve, reject) => {
    const child = spawn(executable, ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('browser_failed')));
  });
}

export async function reopen(recordPath, cipher = windowsCipher, agent = false) {
  const encrypted = await readSmallFile(recordPath, 65536);
  const plaintext = await cipher.unprotect(encrypted, 'manager-instance');
  let record;
  try {
    record = JSON.parse(plaintext.toString('utf8'));
  } finally {
    plaintext.fill(0);
  }
  if (record?.version !== 1 || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
      typeof record.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(record.secret)) throw new Error('instance_unavailable');
  const nonce = newToken();
  const time = String(Date.now());
  const origin = `http://127.0.0.1:${record.port}`;
  const result = await new Promise((resolve, reject) => {
    const fail = () => reject(new Error('instance_unavailable'));
    const req = request({
      hostname: '127.0.0.1', port: record.port, path: '/api/launch', method: 'POST', agent,
      signal: AbortSignal.timeout(3000),
      headers: {
        Authorization: `Bearer ${launchProof(record.secret, `reopen:${time}:${nonce}`)}`,
        'Content-Length': '0', 'X-Bridge-Nonce': nonce, 'X-Bridge-Time': time,
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        fail();
        return;
      }
      let body = '';
      res.on('data', (chunk) => {
        if (body.length + chunk.length > 512) {
          res.destroy();
          fail();
        } else body += chunk.toString('ascii');
      });
      res.once('error', fail);
      res.once('aborted', fail);
      res.once('end', () => resolve(body));
    });
    req.once('error', fail);
    req.end();
  });
  const { url, proof } = JSON.parse(result);
  if (typeof url !== 'string' || !url.startsWith(`${origin}/#`) || !/^[A-Za-z0-9_-]{43}$/.test(url.slice(origin.length + 2)) ||
      !matchesProof(proof, launchProof(record.secret, `opened:${nonce}:${url}`))) throw new Error('instance_unavailable');
  return url;
}

export function defaultDataDir() {
  return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenBotQQBridge');
}

// The OpenBot entry point only opens an existing service. It never enables a bot.
export async function openRunningManager(dataDir, { cipher = windowsCipher, show = openBrowser } = {}) {
  let url;
  try {
    url = await reopen(join(dataDir, 'manager-instance.dpapi'), cipher);
  } catch (error) {
    return error.code === 'ENOENT' ? 'not_running' : 'unavailable';
  }
  try {
    await show(url);
    return 'opened';
  } catch {
    return 'browser_failed';
  }
}

export async function startManager(options, { createBridge, cipher = windowsCipher, show = openBrowser } = {}) {
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
  const dataDir = await realpath(options.dataDir);
  const vault = options.vault ? await realpath(options.vault) : undefined;
  if (vault && (vault.toLowerCase() === join(dataDir, 'credentials').toLowerCase() || !(await stat(vault)).isDirectory())) {
    throw new Error('invalid_options');
  }
  const recordPath = join(dataDir, 'manager-instance.dpapi');
  const release = acquireInstance(dataDir);
  if (!release) {
    if (options.open) {
      let url;
      try {
        url = await reopen(recordPath, cipher);
      } catch {
        throw new Error('instance_unavailable');
      }
      await show(url);
    }
    return { reused: true };
  }

  let bridge;
  let http;
  let stopping;
  function close() {
    stopping ??= (async () => {
      try {
        await http?.close();
      } finally {
        try {
          await bridge?.stop();
        } finally {
          try {
            await rm(recordPath, { force: true });
          } finally {
            release();
          }
        }
      }
    })();
    return stopping;
  }
  try {
    const factory = createBridge ?? (await import('../core/index.mjs')).createBridge;
    const credentials = createCredentialStore(dataDir, vault, cipher);
    bridge = await factory({ dataDir, getCredentials: credentials.getCredentials });
    await bridge.start();
    const secret = newToken();
    http = await createManagerHttp({ bridge, credentials, launchSecret: secret, vaultConfigured: Boolean(vault) });
    const origin = await http.listen(options.port);
    const plaintext = Buffer.from(JSON.stringify({ version: 1, port: Number(new URL(origin).port), secret }));
    try {
      await atomicWrite(recordPath, await cipher.protect(plaintext, 'manager-instance'));
    } finally {
      plaintext.fill(0);
    }
    let browserOpened = false;
    if (options.open) {
      try {
        await show(http.issueLaunch());
        browserOpened = true;
      } catch {
        browserOpened = false;
      }
    }
    return { origin, browserOpened, issueLaunch: http.issueLaunch, close, reused: false };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(HELP);
    return;
  }
  if (process.platform !== 'win32') {
    console.error('此管理工具需要 Windows 和 Node.js 24。');
    process.exitCode = 1;
    return;
  }
  const options = optionsFromArgs(args);
  const instance = await startManager(options);
  if (instance.reused) {
    console.log(options.open ? '已请求打开正在运行的管理页。' : '管理服务已在运行。');
    return;
  }
  if (!options.open || !instance.browserOpened) console.log('服务已运行。再次用同一数据目录启动可打开管理页。');
  else console.log(`QQ 桥接管理服务已启动：${instance.origin}。关闭此窗口或按 Ctrl+C 停止。`);
  const quit = () => {
    process.off('SIGINT', quit);
    process.off('SIGTERM', quit);
    void instance.close().catch(() => { process.exitCode = 1; });
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error) => {
    if (error.message === 'invalid_options') console.error(HELP);
    else if (error.message === 'instance_unavailable') console.error('管理服务正在启动，或本机实例信息无法确认。请稍候再运行启动器。');
    else if (error.code === 'EADDRINUSE') console.error('指定端口已占用，请更换端口或省略 --port。');
    else console.error('管理服务未能启动。请检查 Node.js 24、桥接文件及 Windows 当前用户的加密存储。');
    process.exitCode = 1;
  });
}
