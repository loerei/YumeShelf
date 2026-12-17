/// <reference types="node" />
import * as path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  TranslationSecretStore,
  type SafeStorageLike,
  type SecretStoreFsPromises,
} from './translation-secret-store';

function createMemoryFs(initialFiles: Record<string, Buffer> = {}) {
  const files = new Map<string, Buffer>(
    Object.entries(initialFiles).map(([k, v]) => [path.normalize(k), v])
  );
  const modes = new Map<string, number>();
  const closeSpy = vi.fn(async () => {});
  const syncSpy = vi.fn(async () => {});
  const unlinkSpy = vi.fn(async (target: string) => {
    const norm = path.normalize(target);
    if (!files.has(norm)) {
      const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    files.delete(norm);
    modes.delete(norm);
  });

  let failSyncError: Error | null = null;
  let failRenameError: Error | null = null;

  const fsPromises: SecretStoreFsPromises = {
    readFile: (async (target: string) => {
      const norm = path.normalize(target);
      const buf = files.get(norm);
      if (!buf) {
        const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return Buffer.from(buf);
    }) as unknown as SecretStoreFsPromises['readFile'],
    open: (async (target: string, _flags: string, mode?: number) => {
      const norm = path.normalize(target);
      if (typeof mode === 'number') {
        modes.set(norm, mode);
      }
      files.set(norm, Buffer.alloc(0));
      return {
        writeFile: async (data: Buffer | string) => {
          files.set(norm, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8'));
        },
        sync: async () => {
          await syncSpy();
          if (failSyncError) {
            throw failSyncError;
          }
        },
        close: closeSpy,
      };
    }) as unknown as SecretStoreFsPromises['open'],
    rename: (async (oldPath: string, newPath: string) => {
      if (failRenameError) {
        throw failRenameError;
      }
      const normOld = path.normalize(oldPath);
      const normNew = path.normalize(newPath);
      const data = files.get(normOld);
      if (!data) {
        const err = new Error(`ENOENT: ${oldPath}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      files.set(normNew, data);
      if (modes.has(normOld)) {
        modes.set(normNew, modes.get(normOld)!);
        modes.delete(normOld);
      }
      files.delete(normOld);
    }) as unknown as SecretStoreFsPromises['rename'],
    unlink: unlinkSpy as unknown as SecretStoreFsPromises['unlink'],
    mkdir: (async () => undefined) as unknown as SecretStoreFsPromises['mkdir'],
  };

  return {
    files,
    modes,
    fsPromises,
    closeSpy,
    syncSpy,
    unlinkSpy,
    setFailSync: (err: Error | null) => {
      failSyncError = err;
    },
    setFailRename: (err: Error | null) => {
      failRenameError = err;
    },
  };
}

function createFakeSafeStorage(available = true): SafeStorageLike {
  const prefix = Buffer.from('ENCv1:');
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

describe('TranslationSecretStore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serializes concurrent setKey calls, writes mode 0o600 encrypted bytes, and never exposes keys via JSON.stringify or getSecretStatus', async () => {
    const mem = createMemoryFs();
    const safeStorage = createFakeSafeStorage(true);
    const secretsPath = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\save_editor_translation_secrets.enc';

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000000000,
    });

    await Promise.all([
      store.setKey('azure', 'AZ_SECRET_123'),
      store.setKey('deepl', 'DL_SECRET_456'),
    ]);

    expect(Object.keys(store)).toEqual([]);
    expect(JSON.stringify(store)).toBe('{}');

    const status = await store.getSecretStatus();
    expect(status).toEqual({
      persistenceMode: 'os-keychain',
      configured: { azure: true, deepl: true, openai: false },
    });
    expect(JSON.stringify(status)).not.toContain('AZ_SECRET_123');
    expect(JSON.stringify(status)).not.toContain('DL_SECRET_456');

    expect(await store.getKey('azure')).toBe('AZ_SECRET_123');
    expect(await store.getKey('deepl')).toBe('DL_SECRET_456');

    const normPath = path.normalize(secretsPath);
    expect(mem.modes.get(normPath)).toBe(0o600);
    const written = mem.files.get(normPath)!;
    expect(written.subarray(0, 6).toString('utf8')).toBe('ENCv1:');

    await store.clearKey('azure');
    expect(await store.getKey('azure')).toBeUndefined();
    expect(await store.getKey('deepl')).toBe('DL_SECRET_456');
  });

  it('treats schemaVersion > 1 as read-only without quarantining and rejects setKey/clearKey with FUTURE_SCHEMA_VERSION', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const secretsPath = '/home/alice/.config/YumeShelf/save_editor_translation_secrets.enc';
    const futurePayload = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 2, keys: { azure: 'FUTURE_AZ_KEY' } })
    );
    const mem = createMemoryFs({ [secretsPath]: futurePayload });

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000000123,
    });

    expect(await store.getKey('azure')).toBe('FUTURE_AZ_KEY');
    await expect(store.setKey('deepl', 'NEW_KEY')).rejects.toThrow('FUTURE_SCHEMA_VERSION');
    await expect(store.clearKey('azure')).rejects.toThrow('FUTURE_SCHEMA_VERSION');

    const normPath = path.normalize(secretsPath);
    expect(mem.files.has(normPath)).toBe(true);
    expect(mem.files.get(normPath)!.equals(futurePayload)).toBe(true);
    expect([...mem.files.keys()].some((k) => k.includes('.corrupt.'))).toBe(false);
    expect(await store.getKey('azure')).toBe('FUTURE_AZ_KEY');
  });

  it('quarantines corrupt .enc file and emits user-path-redacted warning with zero secret material', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const secretsPath = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\save_editor_translation_secrets.enc';
    const mem = createMemoryFs({
      [secretsPath]: Buffer.from('CORRUPT_BYTES_NOT_ENCRYPTED'),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000000999,
    });

    expect(await store.getKey('azure')).toBeUndefined();
    const normPrefix = path.normalize(`${secretsPath}.corrupt.1700000000999`);
    const quarantinedKeys = [...mem.files.keys()].filter(
      (key) => key.startsWith(`${normPrefix}.`) && /^[1-9]\d*$/.test(key.slice(normPrefix.length + 1))
    );
    expect(quarantinedKeys).toHaveLength(1);
    expect(mem.files.has(path.normalize(secretsPath))).toBe(false);

    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).toContain('<USER_DIR>');
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('AZ_SECRET');
  });

  it('closes temp handle, unlinks .tmp sibling, and leaves #keys unmutated on sync() or rename() failure', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const secretsPath = '/tmp/test-secrets.enc';
    const mem = createMemoryFs();

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000001000,
    });

    await store.setKey('azure', 'INITIAL_KEY');
    mem.closeSpy.mockClear();
    mem.unlinkSpy.mockClear();

    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    mem.setFailSync(enospc);
    await expect(store.setKey('azure', 'UPDATED_KEY')).rejects.toThrow('ENOSPC');
    expect(mem.closeSpy).toHaveBeenCalledTimes(1);
    expect(mem.unlinkSpy).toHaveBeenCalledTimes(1);
    expect([...mem.files.keys()].some((k) => k.includes('.tmp.'))).toBe(false);
    expect(await store.getKey('azure')).toBe('INITIAL_KEY');

    mem.setFailSync(null);
    mem.closeSpy.mockClear();
    mem.unlinkSpy.mockClear();

    const eio = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    mem.setFailRename(eio);
    await expect(store.clearKey('azure')).rejects.toThrow('EIO');
    expect(mem.closeSpy).toHaveBeenCalledTimes(1);
    expect(mem.unlinkSpy).toHaveBeenCalledTimes(1);
    expect([...mem.files.keys()].some((k) => k.includes('.tmp.'))).toBe(false);
    expect(await store.getKey('azure')).toBe('INITIAL_KEY');
  });

  it('stores keys in session RAM only and writes zero files when safeStorage encryption is unavailable', async () => {
    const safeStorage = createFakeSafeStorage(false);
    const secretsPath = '/home/alice/.config/YumeShelf/save_editor_translation_secrets.enc';
    const mem = createMemoryFs();

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
    });

    await store.setKey('openai', 'OPENAI_SESSION_KEY');
    expect(await store.getKey('openai')).toBe('OPENAI_SESSION_KEY');
    expect(await store.getSecretStatus()).toEqual({
      persistenceMode: 'session-memory',
      configured: { azure: false, deepl: false, openai: true },
    });
    expect(mem.files.size).toBe(0);
  });

  it('emits domain-prefixed dual-cause <USER_DIR>-redacted warning and resets to empty payload when quarantine rename fails', async () => {
    const secretsPath =
      'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\save_editor_translation_secrets.enc';
    const mem = createMemoryFs({
      [secretsPath]: Buffer.from('UNDECRYPTABLE_BYTES'),
    });
    mem.setFailRename(
      Object.assign(
        new Error(
          'EIO renaming C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\save_editor_translation_secrets.enc'
        ),
        { code: 'EIO' }
      )
    );
    const safeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: () => {
        throw new Error('Decrypt failed for C:\\Users\\bob\\keychain');
      },
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const store = new TranslationSecretStore({
      safeStorage,
      secretsFilePath: secretsPath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000002000,
    });

    expect(await store.getKey('azure')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const [message, meta] = warnSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toContain('[save-editor][secret-store]');
    expect(message).toContain('(quarantine rename failed)');
    expect(meta.quarantineFailed).toBe(true);
    expect(JSON.stringify(meta.causeChain)).toContain('Decrypt failed for <USER_DIR>');
    expect(JSON.stringify(meta.quarantineErrorChain)).toContain('EIO renaming <USER_DIR>');

    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('bob');
  });
});
