import { setTimeout as delay } from 'node:timers/promises';
import { defaultDataDir, openRunningManager, startManager } from '../独立桥接/manager/server.mjs';

const mode = process.argv[2];
const dataDir = defaultDataDir();
let closeRequested = false;
const parentClosed = new Promise((resolve) => {
  function closed() {
    closeRequested = true;
    resolve();
  }
  process.stdin.once('end', closed);
  process.stdin.once('error', closed);
  process.stdin.resume();
});

async function checkExisting(show) {
  const deadline = Date.now() + 12_000;
  do {
    if (closeRequested) return 'unavailable';
    const result = await openRunningManager(dataDir, { show });
    if (result === 'opened' || result === 'browser_failed') return result;
    await delay(250);
  } while (Date.now() < deadline);
  return 'unavailable';
}

let instance;
try {
  if (process.platform !== 'win32' || !['start', 'manage'].includes(mode)) throw new Error('invalid_launch');
  instance = await startManager({ dataDir, open: false, port: 0 });
  if (instance.reused && mode === 'start' && await checkExisting(() => {}) !== 'opened') throw new Error('instance_unavailable');
  const opened = mode !== 'manage' || (!closeRequested && (await checkExisting()) === 'opened');
  console.log(instance.reused ? (opened ? 'REUSED' : 'OPEN_FAILED') : (opened ? 'OWNED' : 'OWNED_OPEN_FAILED'));
  if (!instance.reused) await parentClosed;
} catch {
  console.log('FAILED');
  process.exitCode = 1;
} finally {
  await instance?.close?.();
  process.stdin.destroy();
}
