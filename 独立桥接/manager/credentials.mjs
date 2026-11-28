import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const isAppId = (value) => typeof value === 'string' && /^[0-9]{1,32}$/.test(value);
export const isSecret = (value) => typeof value === 'string' && /^[\x21-\x7E]{1,256}$/.test(value);

export async function readSmallFile(path, limit) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error('invalid_file');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error('invalid_file');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

export async function atomicWrite(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function dpapi(operation, input, scope) {
  if (process.platform !== 'win32') throw new Error('windows_required');
  if (!/^(?:manager-instance|qq:[0-9]{1,32})$/.test(scope)) throw new Error('invalid_dpapi_scope');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ErrorActionPreference='Stop'; try {
    Add-Type -AssemblyName System.Security;
    $source=[Console]::OpenStandardInput();
    $buffer=New-Object System.IO.MemoryStream;
    $source.CopyTo($buffer);
    $inputBytes=$buffer.ToArray();
    $entropy=[System.Text.Encoding]::ASCII.GetBytes('OpenBotQQBridge:v1:${scope}');
    $output=[System.Security.Cryptography.ProtectedData]::${operation}($inputBytes,$entropy,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);
    [Console]::OpenStandardOutput().Write($output,0,$output.Length);
  } catch { exit 1 }`;
  // The child receives bytes on stdin, never via environment or command arguments.
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 10000,
    });
    const result = [];
    let size = 0;
    child.stdout.on('data', (bytes) => {
      size += bytes.length;
      if (size > 65536) child.kill();
      else result.push(bytes);
    });
    const fail = () => reject(new Error('dpapi_failed'));
    child.stdin.on('error', fail);
    child.on('error', fail);
    child.on('close', (code) => {
      const success = code === 0 && size > 0 && size <= 65536;
      const output = success ? Buffer.concat(result, size) : null;
      for (const bytes of result) bytes.fill(0);
      if (output) resolve(output);
      else fail();
    });
    child.stdin.end(input);
  });
}

export const windowsCipher = {
  protect: (input, scope) => dpapi('Protect', input, scope),
  unprotect: (input, scope) => dpapi('Unprotect', input, scope),
};

export function createCredentialStore(dataDir, vault, cipher = windowsCipher) {
  const local = join(dataDir, 'credentials');

  function pathFor(root, appId) {
    if (!isAppId(appId)) throw new Error('invalid_app_id');
    return join(root, `${appId}.dpapi`);
  }

  async function read(root, appId) {
    const path = pathFor(root, appId);
    let encrypted;
    try {
      if (!(await lstat(path)).isFile()) throw new Error('invalid_credential_file');
      encrypted = await readSmallFile(path, 65536);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const plaintext = await cipher.unprotect(encrypted, `qq:${appId}`);
    try {
      const record = JSON.parse(plaintext.toString('utf8'));
      if (record?.version !== 1 || record.appId !== appId || !isSecret(record.appSecret)) {
        throw new Error('invalid_credential_record');
      }
      return { appId, appSecret: record.appSecret };
    } finally {
      plaintext.fill(0);
    }
  }

  return {
    async getCredentials(appId) {
      const credentials = (await read(local, appId)) ?? (vault ? await read(vault, appId) : null);
      if (!credentials) throw Object.assign(new Error('credential_missing'), { code: 'credential_missing' });
      return credentials;
    },
    async save(appId, appSecret) {
      const path = pathFor(local, appId);
      if (!isSecret(appSecret)) throw new Error('invalid_credential');
      const plaintext = Buffer.from(JSON.stringify({ version: 1, appId, appSecret }));
      try {
        await atomicWrite(path, await cipher.protect(plaintext, `qq:${appId}`));
      } finally {
        plaintext.fill(0);
      }
    },
    remove: (appId) => rm(pathFor(local, appId), { force: true }),
  };
}
