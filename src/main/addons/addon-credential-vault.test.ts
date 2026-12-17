import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAddonError, type AddonCredentialField } from '@yumeshelf/addons';
import type { SafeStorageLike, SecretStoreFsPromises } from '../core/secret-store-types';
import { AddonCredentialVault, MAX_CREDENTIAL_VALUE_CHARS } from './addon-credential-vault';

function createMockSafeStorage(available = true): SafeStorageLike {
  const prefix = Buffer.from('ENC:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => Buffer.concat([prefix, Buffer.from(plainText, 'utf8')]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Decryption failed: invalid cipher header');
      }
      return encrypted.subarray(prefix.length).toString('utf8');
    },
  };
}

const SAMPLE_SCHEMA: readonly AddonCredentialField[] = [
  { key: 'api_key', label: 'API Key', envVar: 'OPENAI_API_KEY', required: true },
  { key: 'org-id', label: 'Org ID' },
];

describe('AddonCredentialVault', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-cred-vault-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('persists encrypted multi-tenant credentials, returns boolean-only status, and resolves env vars', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'credentials.enc');
    const safeStorage = createMockSafeStorage(true);

    const vault = new AddonCredentialVault({ safeStorage, credentialsFilePath: filePath });
    await vault.setCredential('addon-a', 'api_key', 'sk-secret-aaa');
    await vault.setCredential('addon-a', 'org-id', 'org-1234');
    await vault.setCredential('addon-b', 'api_key', 'sk-secret-bbb');

    const status = await vault.getStatus('addon-a', SAMPLE_SCHEMA);
    expect(status).toEqual({
      persistenceMode: 'os-keychain',
      configured: { api_key: true, 'org-id': true },
    });

    const resolved = await vault.resolveEnvForAddon('addon-a', SAMPLE_SCHEMA);
    expect(resolved).toEqual({
      env: {
        OPENAI_API_KEY: 'sk-secret-aaa',
        YUMESHELF_CREDENTIAL_ORG_ID: 'org-1234',
      },
      secretValues: ['sk-secret-aaa', 'org-1234'],
      missingRequired: [],
    });

    // Reload from disk in a fresh instance
    const reloaded = new AddonCredentialVault({ safeStorage, credentialsFilePath: filePath });
    expect(await reloaded.resolveEnvForAddon('addon-b', SAMPLE_SCHEMA)).toEqual({
      env: { OPENAI_API_KEY: 'sk-secret-bbb' },
      secretValues: ['sk-secret-bbb'],
      missingRequired: [],
    });

    // Delete single key and clear addon
    await reloaded.deleteCredential('addon-a', 'org-id');
    expect((await reloaded.getStatus('addon-a', SAMPLE_SCHEMA)).configured).toEqual({
      api_key: true,
      'org-id': false,
    });

    await reloaded.clearAddonCredentials('addon-a');
    expect((await reloaded.getStatus('addon-a', SAMPLE_SCHEMA)).configured).toEqual({
      api_key: false,
      'org-id': false,
    });
    // addon-b untouched
    expect((await reloaded.getStatus('addon-b', SAMPLE_SCHEMA)).configured.api_key).toBe(true);
  });

  it('operates in session-memory mode without writing plaintext to disk when safeStorage is unavailable', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'credentials.enc');
    const vault = new AddonCredentialVault({
      safeStorage: createMockSafeStorage(false),
      credentialsFilePath: filePath,
    });

    await vault.setCredential('addon-a', 'api_key', 'mem-only-secret');
    const status = await vault.getStatus('addon-a', SAMPLE_SCHEMA);
    expect(status).toEqual({
      persistenceMode: 'session-memory',
      configured: { api_key: true, 'org-id': false },
    });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('enforces future-schema guard (schemaVersion > 1) and quarantines corrupt files', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'credentials.enc');
    const safeStorage = createMockSafeStorage(true);

    // Future schema version: reads succeed, writes throw FUTURE_SCHEMA_VERSION, clearAddonCredentials on absent addon is no-op
    await fsPromises.writeFile(
      filePath,
      safeStorage.encryptString(
        JSON.stringify({
          schemaVersion: 2,
          addons: { 'addon-a': { api_key: 'future-secret' } },
        })
      )
    );
    const futureVault = new AddonCredentialVault({ safeStorage, credentialsFilePath: filePath });
    expect((await futureVault.getStatus('addon-a', SAMPLE_SCHEMA)).configured.api_key).toBe(true);
    await expect(futureVault.setCredential('addon-a', 'api_key', 'new')).rejects.toThrow(
      'FUTURE_SCHEMA_VERSION'
    );
    await expect(futureVault.clearAddonCredentials('addon-without-creds')).resolves.toBeUndefined();

    // Corrupt file: quarantined to *.corrupt.<ts>
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fsPromises.writeFile(filePath, Buffer.from('not-valid-encrypted-bytes'));
    const corruptVault = new AddonCredentialVault({
      safeStorage,
      credentialsFilePath: filePath,
      nowProvider: () => 1700000000000,
    });
    expect((await corruptVault.getStatus('addon-a', SAMPLE_SCHEMA)).configured.api_key).toBe(false);
    const files = await fsPromises.readdir(dir);
    expect(files.some((f) => f.includes('credentials.enc.corrupt.1700000000000'))).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('recovers from transient non-ENOENT readFile errors (EBUSY) without marking vault loaded or overwriting existing credentials', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'credentials.enc');
    const safeStorage = createMockSafeStorage(true);

    // Pre-populate disk with addon-existing credentials
    const seedVault = new AddonCredentialVault({ safeStorage, credentialsFilePath: filePath });
    await seedVault.setCredential('addon-existing', 'api_key', 'persisted-secret-xyz');

    let readAttempts = 0;
    const flakyFs: SecretStoreFsPromises = {
      ...fsPromises,
      readFile: (async (...args: Parameters<typeof fsPromises.readFile>) => {
        readAttempts++;
        if (readAttempts === 1) {
          const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return fsPromises.readFile(...args);
      }) as typeof fsPromises.readFile,
    };

    const vault = new AddonCredentialVault({
      safeStorage,
      credentialsFilePath: filePath,
      fsPromises: flakyFs,
    });

    // First operation rejects with EBUSY (and must NOT mark #loaded = true)
    await expect(vault.getStatus('addon-existing', SAMPLE_SCHEMA)).rejects.toMatchObject({
      code: 'EBUSY',
    });

    // Subsequent setCredential retries readFile and preserves addon-existing!
    await vault.setCredential('addon-new', 'api_key', 'new-secret-999');
    expect(readAttempts).toBe(2);

    const reloaded = new AddonCredentialVault({ safeStorage, credentialsFilePath: filePath });
    expect((await reloaded.resolveEnvForAddon('addon-existing', SAMPLE_SCHEMA)).env).toEqual({
      OPENAI_API_KEY: 'persisted-secret-xyz',
    });
    expect((await reloaded.resolveEnvForAddon('addon-new', SAMPLE_SCHEMA)).env).toEqual({
      OPENAI_API_KEY: 'new-secret-999',
    });
  });

  it('rejects blocked env vars (case-insensitively), oversized values > 8192, NUL bytes, and prototype keys', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'credentials.enc');
    const vault = new AddonCredentialVault({
      safeStorage: createMockSafeStorage(true),
      credentialsFilePath: filePath,
    });

    // Oversized value > 8192 chars
    expect(() =>
      vault.setCredential('addon-a', 'api_key', 'x'.repeat(MAX_CREDENTIAL_VALUE_CHARS + 1))
    ).toThrow();
    try {
      await vault.setCredential('addon-a', 'api_key', 'x'.repeat(MAX_CREDENTIAL_VALUE_CHARS + 1));
    } catch (err) {
      expect(isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY').toBe(true);
    }

    // NUL byte
    try {
      await vault.setCredential('addon-a', 'api_key', 'abc\0def');
      expect.unreachable();
    } catch (err) {
      expect(isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY').toBe(true);
    }

    // Prototype keys
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      expect(() => vault.setCredential('addon-a', badKey, 'ok')).toThrow();
      expect(() => vault.setCredential(badKey, 'api_key', 'ok')).toThrow();
    }

    // Blocked env-var defense-in-depth in resolveEnvForAddon()
    await vault.setCredential('addon-a', 'k1', 'secret-val');
    for (const badEnv of ['DYLD_LIBRARY_PATH', 'LD_AUDIT', 'PATHEXT', 'Path', 'ComSpec']) {
      await expect(
        vault.resolveEnvForAddon('addon-a', [{ key: 'k1', label: 'K1', envVar: badEnv }])
      ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY');
    }
  });

  it('emits domain-prefixed dual-cause <USER_DIR>-redacted warning and resets to empty payload when quarantine rename fails', async () => {
    const filePath = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\credentials.enc';
    const memFiles = new Map<string, Buffer>([
      [path.normalize(filePath), Buffer.from('UNDECRYPTABLE_BYTES')],
    ]);

    const memFs: SecretStoreFsPromises = {
      readFile: (async (target: string) => {
        const buf = memFiles.get(path.normalize(target));
        if (!buf) {
          throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
        }
        return Buffer.from(buf);
      }) as unknown as SecretStoreFsPromises['readFile'],
      open: (async () => {
        throw new Error('unexpected open');
      }) as unknown as SecretStoreFsPromises['open'],
      rename: (async () => {
        throw Object.assign(
          new Error('EIO renaming C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\credentials.enc'),
          { code: 'EIO' }
        );
      }) as unknown as SecretStoreFsPromises['rename'],
      unlink: (async () => undefined) as unknown as SecretStoreFsPromises['unlink'],
      mkdir: (async () => undefined) as unknown as SecretStoreFsPromises['mkdir'],
    };

    const safeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: () => {
        throw new Error('Decrypt failed for C:\\Users\\bob\\keychain');
      },
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const vault = new AddonCredentialVault({
      safeStorage,
      credentialsFilePath: filePath,
      fsPromises: memFs,
      nowProvider: () => 1700000002000,
    });

    const status = await vault.getStatus('addon-a', SAMPLE_SCHEMA);
    expect(status.configured).toEqual({ api_key: false, 'org-id': false });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const [message, meta] = warnSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toContain('[addons][credential-vault]');
    expect(message).toContain('(quarantine rename failed)');
    expect(meta.quarantineFailed).toBe(true);
    expect(JSON.stringify(meta.causeChain)).toContain('Decrypt failed for <USER_DIR>');
    expect(JSON.stringify(meta.quarantineErrorChain)).toContain('EIO renaming <USER_DIR>');

    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('bob');
  });
});
