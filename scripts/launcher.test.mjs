import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manager = pathToFileURL(resolve(process.env.BRIDGE_BASELINE_MANAGER || join(root, '独立桥接/manager/server.mjs')));
const { startManager } = await import(manager.href);

function worker(local) {
  const child = spawn(process.execPath, [join(root, 'launcher/background.mjs'), 'start'], {
    windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: local, APPDATA: join(local, 'roaming') },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  const ready = once(child.stdout, 'data').then(([line]) => line.toString().trim());
  return { child, ready, exited };
}

test('background mode reuses the existing manager then releases its own lock on stop', { timeout: 30_000 }, async () => {
  const local = await mkdtemp(join(root, 'launcher/.test-'));
  const dataDir = join(local, 'OpenBotQQBridge');
  const record = join(dataDir, 'manager-instance.dpapi');
  const existing = await startManager({ dataDir, open: false, port: 0 }, {
    createBridge: async () => ({ async start() {}, async stop() {} }),
  });
  let owned;
  try {
    const before = await readFile(record);
    const reused = worker(local);
    assert.equal(await reused.ready, 'REUSED');
    assert.deepEqual(await reused.exited, [0, null]);
    assert.deepEqual(await readFile(record), before);
    assert.equal((await fetch(existing.origin)).status, 200);
    await existing.close();

    owned = worker(local);
    assert.equal(await owned.ready, 'OWNED');
    const repeat = worker(local);
    assert.equal(await repeat.ready, 'REUSED');
    assert.deepEqual(await repeat.exited, [0, null]);
    owned.child.stdin.end();
    assert.deepEqual(await owned.exited, [0, null]);
    await assert.rejects(readFile(record), { code: 'ENOENT' });
  } finally {
    owned?.child.stdin.end();
    await owned?.exited;
    await existing.close();
    await rm(local, { recursive: true, force: true });
  }
});
