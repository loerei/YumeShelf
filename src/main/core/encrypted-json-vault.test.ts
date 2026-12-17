/// <reference types="node" />
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPlainObject } from '../../shared/object-guards';
import { extractSanitizedCauseChain } from '../../shared/path-sanitizer';
import {
  EncryptedJsonVault,
  VAULT_NO_CHANGE,
  type EncryptedJsonVaultOptions,
  type EncryptedJsonVaultQuarantineWarningInfo,
} from './encrypted-json-vault';
import type { SafeStorageLike, SecretStoreFsPromises } from './secret-store-types';

interface TestPayload {
  items: Record<string, string>;
}

function createFakeSafeStorage(available = true): SafeStorageLike {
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

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function createMemoryFs(initialFiles: Record<string, Buffer> = {}) {
  const files = new Map<string, Buffer>(
    Object.entries(initialFiles).map(([k, v]) => [path.normalize(k), Buffer.from(v)])
  );
  const modes = new Map<string, number>();

  const openCalls: Array<{ target: string; flags: string; mode: number | undefined }> = [];
  const closeSpy = vi.fn(async () => {});
  const syncSpy = vi.fn(async () => {});
  const unlinkSpy = vi.fn(async (target: string) => {
    const norm = path.normalize(target);
    if (!files.has(norm)) {
      throw makeErrno('ENOENT', `ENOENT: ${target}`);
    }
    files.delete(norm);
    modes.delete(norm);
  });
  const chmodSpy = vi.fn(async (target: string, mode: number) => {
    const norm = path.normalize(target);
    if (!files.has(norm)) {
      throw makeErrno('ENOENT', `ENOENT: ${target}`);
    }
    modes.set(norm, mode);
  });
  const statSpy = vi.fn(async (target: string) => {
    const norm = path.normalize(target);
    if (!files.has(norm)) {
      throw makeErrno('ENOENT', `ENOENT: ${target}`);
    }
    return { mode: modes.get(norm) ?? 0o600 };
  });

  let failSyncError: Error | null = null;
  let failRenameError: Error | null = null;
  let exdevOnFirstRename = false;
  let epermOnReadOnlyDest = false;

  const renameSpy = vi.fn(async (oldPath: string, newPath: string) => {
    if (failRenameError) {
      throw failRenameError;
    }
    if (exdevOnFirstRename) {
      exdevOnFirstRename = false;
      throw makeErrno('EXDEV', 'EXDEV: cross-device link not permitted');
    }
    const normOld = path.normalize(oldPath);
    const normNew = path.normalize(newPath);
    if (epermOnReadOnlyDest) {
      const destMode = modes.get(normNew);
      if (typeof destMode === 'number' && (destMode & 0o222) === 0) {
        throw makeErrno('EPERM', `EPERM: read-only destination ${newPath}`);
      }
    }
    const data = files.get(normOld);
    if (!data) {
      throw makeErrno('ENOENT', `ENOENT: ${oldPath}`);
    }
    files.set(normNew, Buffer.from(data));
    if (modes.has(normOld)) {
      modes.set(normNew, modes.get(normOld)!);
      modes.delete(normOld);
    }
    files.delete(normOld);
  });

  const copyFileSpy = vi.fn(async (src: string, dest: string) => {
    const normSrc = path.normalize(src);
    const normDest = path.normalize(dest);
    const data = files.get(normSrc);
    if (!data) {
      throw makeErrno('ENOENT', `ENOENT: ${src}`);
    }
    files.set(normDest, Buffer.from(data));
    modes.set(normDest, modes.get(normSrc) ?? 0o600);
  });

  const fsPromises: SecretStoreFsPromises = {
    readFile: (async (target: string) => {
      const norm = path.normalize(target);
      const buf = files.get(norm);
      if (!buf) {
        throw makeErrno('ENOENT', `ENOENT: ${target}`);
      }
      return Buffer.from(buf);
    }) as unknown as SecretStoreFsPromises['readFile'],
    open: (async (target: string, flags: string, mode?: number) => {
      openCalls.push({ target, flags, mode });
      const norm = path.normalize(target);
      if (flags === 'wx' && files.has(norm)) {
        throw makeErrno('EEXIST', `EEXIST: ${target}`);
      }
      if (flags !== 'r+') {
        files.set(norm, Buffer.alloc(0));
        if (typeof mode === 'number') {
          modes.set(norm, mode);
        }
      } else if (!files.has(norm)) {
        throw makeErrno('ENOENT', `ENOENT: ${target}`);
      }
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
    rename: renameSpy as unknown as SecretStoreFsPromises['rename'],
    unlink: unlinkSpy as unknown as SecretStoreFsPromises['unlink'],
    mkdir: (async () => undefined) as unknown as SecretStoreFsPromises['mkdir'],
    copyFile: copyFileSpy as unknown as SecretStoreFsPromises['copyFile'],
    stat: statSpy,
    chmod: chmodSpy,
  };

  return {
    files,
    modes,
    openCalls,
    fsPromises,
    closeSpy,
    syncSpy,
    unlinkSpy,
    renameSpy,
    copyFileSpy,
    statSpy,
    chmodSpy,
    setFailSync: (err: Error | null) => {
      failSyncError = err;
    },
    setFailRename: (err: Error | null) => {
      failRenameError = err;
    },
    setExdevOnFirstRename: (enabled: boolean) => {
      exdevOnFirstRename = enabled;
    },
    setEpermOnReadOnlyDest: (enabled: boolean) => {
      epermOnReadOnlyDest = enabled;
    },
  };
}

function createVault(
  overrides: Partial<EncryptedJsonVaultOptions<TestPayload>> & {
    safeStorage: SafeStorageLike;
    filePath: string;
  }
): EncryptedJsonVault<TestPayload> {
  return new EncryptedJsonVault<TestPayload>({
    currentSchemaVersion: 1,
    emptyPayload: () => ({ items: {} }),
    parsePayload: (raw, isFutureVersion) => {
      if (!isFutureVersion && !isPlainObject(raw.items)) {
        throw new Error('Payload missing items object');
      }
      const items: Record<string, string> = {};
      if (isPlainObject(raw.items)) {
        for (const [k, v] of Object.entries(raw.items)) {
          if (typeof v === 'string') {
            items[k] = v;
          }
        }
      }
      return { items };
    },
    serializePayload: (payload) => ({ items: { ...payload.items } }),
    ...overrides,
  });
}

describe('EncryptedJsonVault', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects non-positive or non-integer currentSchemaVersion in constructor with RangeError', () => {
    const safeStorage = createFakeSafeStorage(true);
    for (const invalidVersion of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createVault({
          safeStorage,
          filePath: '/tmp/vault.enc',
          currentSchemaVersion: invalidVersion,
        })
      ).toThrow(RangeError);
    }
  });

  it('keeps state non-enumerable and opens temp files exclusively with wx and mode 0o600', async () => {
    const mem = createMemoryFs();
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/vault.enc';
    const vault = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000000000,
    });

    await vault.mutate((current) => ({ items: { ...current.items, alpha: 'secret-1' } }));

    expect(Object.keys(vault)).toEqual([]);
    expect(JSON.stringify(vault)).toBe('{}');
    expect(mem.openCalls).toHaveLength(1);
    expect(mem.openCalls[0].flags).toBe('wx');
    expect(mem.openCalls[0].mode).toBe(0o600);
    expect(mem.modes.get(path.normalize(filePath))).toBe(0o600);
  });

  it('supports os-keychain and session-memory (zero disk writes) modes and serializes concurrent FIFO mutations', async () => {
    const memKeychain = createMemoryFs();
    const keychainVault = createVault({
      safeStorage: createFakeSafeStorage(true),
      filePath: '/tmp/keychain-vault.enc',
      fsPromises: memKeychain.fsPromises,
    });
    expect(keychainVault.persistenceMode).toBe('os-keychain');

    const order: string[] = [];
    await Promise.all([
      keychainVault.mutate((cur) => {
        order.push('first');
        return { items: { ...cur.items, a: '1' } };
      }),
      keychainVault.mutate((cur) => {
        order.push('second');
        return { items: { ...cur.items, b: '2' } };
      }),
      keychainVault.mutate((cur) => {
        order.push('third');
        return { items: { ...cur.items, c: '3' } };
      }),
    ]);

    expect(order).toEqual(['first', 'second', 'third']);
    expect(await keychainVault.read((p) => p.items)).toEqual({ a: '1', b: '2', c: '3' });

    const memSession = createMemoryFs();
    const sessionVault = createVault({
      safeStorage: createFakeSafeStorage(false),
      filePath: '/tmp/session-vault.enc',
      fsPromises: memSession.fsPromises,
    });
    expect(sessionVault.persistenceMode).toBe('session-memory');

    await sessionVault.mutate((cur) => ({ items: { ...cur.items, temp: 'ram-only' } }));
    expect(await sessionVault.read((p) => p.items)).toEqual({ temp: 'ram-only' });
    expect(memSession.files.size).toBe(0);
    expect(memSession.openCalls).toHaveLength(0);
  });

  it('falls back to copy+sync+rename+unlink on EXDEV cross-volume rename', async () => {
    const mem = createMemoryFs();
    mem.setExdevOnFirstRename(true);
    const filePath = '/mnt/vol2/vault.enc';
    const vault = createVault({
      safeStorage: createFakeSafeStorage(true),
      filePath,
      fsPromises: mem.fsPromises,
    });

    await vault.mutate(() => ({ items: { token: 'exdev-ok' } }));

    expect(mem.copyFileSpy).toHaveBeenCalledTimes(1);
    expect(mem.unlinkSpy).toHaveBeenCalledTimes(1);
    expect(await vault.read((p) => p.items)).toEqual({ token: 'exdev-ok' });
    expect(mem.files.has(path.normalize(filePath))).toBe(true);
  });

  it('recovers from EPERM on read-only vault file by invoking optional stat/chmod (0o400 -> 0o600)', async () => {
    vi.useFakeTimers();
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/readonly-vault.enc';
    const initialBytes = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 1, items: { k: 'v1' } })
    );
    const mem = createMemoryFs({ [filePath]: initialBytes });
    mem.modes.set(path.normalize(filePath), 0o400);
    mem.setEpermOnReadOnlyDest(true);

    const vault = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
    });

    const mutationPromise = vault.mutate(() => ({ items: { k: 'v2' } }));
    await vi.advanceTimersByTimeAsync(100);
    await mutationPromise;

    expect(mem.statSpy).toHaveBeenCalledWith(filePath);
    expect(mem.chmodSpy).toHaveBeenCalledWith(filePath, 0o600);
    expect(await vault.read((p) => p.items)).toEqual({ k: 'v2' });
  });

  it('allows VAULT_NO_CHANGE before future-schema guard and supports default and custom onFutureVersionMutation errors', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/future-vault.enc';
    const futureBytes = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 2, items: { existing: 'future-val' } })
    );
    const mem = createMemoryFs({ [filePath]: futureBytes });

    const defaultVault = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
    });
    expect(await defaultVault.read((p) => p.items)).toEqual({ existing: 'future-val' });
    expect(await defaultVault.mutate(() => VAULT_NO_CHANGE)).toBe(false);
    await expect(
      defaultVault.mutate((cur) => ({ items: { ...cur.items, next: 'fail' } }))
    ).rejects.toThrow('FUTURE_SCHEMA_VERSION');

    const customVault = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
      onFutureVersionMutation: () => new Error('CUSTOM_FUTURE_GUARD'),
    });
    expect(await customVault.mutate(() => VAULT_NO_CHANGE)).toBe(false);
    await expect(
      customVault.mutate((cur) => ({ items: { ...cur.items, next: 'fail' } }))
    ).rejects.toThrow('CUSTOM_FUTURE_GUARD');
  });

  it('retries disk hydration after transient EBUSY readFile failure without overwriting persisted data', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/flaky-vault.enc';
    const initialBytes = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 1, items: { persisted: 'keep-me' } })
    );
    const mem = createMemoryFs({ [filePath]: initialBytes });

    let readCalls = 0;
    const baseReadFile = mem.fsPromises.readFile;
    const flakyFs: SecretStoreFsPromises = {
      ...mem.fsPromises,
      readFile: (async (...args: Parameters<typeof baseReadFile>) => {
        readCalls++;
        if (readCalls === 1) {
          throw makeErrno('EBUSY', 'EBUSY: resource busy');
        }
        return baseReadFile(...args);
      }) as SecretStoreFsPromises['readFile'],
    };

    const vault = createVault({
      safeStorage,
      filePath,
      fsPromises: flakyFs,
    });

    await expect(vault.read((p) => p.items)).rejects.toMatchObject({ code: 'EBUSY' });
    await vault.mutate((cur) => ({ items: { ...cur.items, added: 'new-val' } }));

    expect(readCalls).toBe(2);
    expect(await vault.read((p) => p.items)).toEqual({
      persisted: 'keep-me',
      added: 'new-val',
    });
  });

  it('rolls back in-memory state and cleans up temp file on sync and rename failures', async () => {
    const mem = createMemoryFs();
    const vault = createVault({
      safeStorage: createFakeSafeStorage(true),
      filePath: '/tmp/rollback-vault.enc',
      fsPromises: mem.fsPromises,
    });

    await vault.mutate(() => ({ items: { k: 'initial' } }));
    mem.closeSpy.mockClear();
    mem.unlinkSpy.mockClear();

    mem.setFailSync(makeErrno('ENOSPC', 'ENOSPC: disk full'));
    await expect(vault.mutate(() => ({ items: { k: 'after-sync-fail' } }))).rejects.toThrow(
      'ENOSPC'
    );
    expect(mem.closeSpy).toHaveBeenCalledTimes(1);
    expect(mem.unlinkSpy).toHaveBeenCalledTimes(1);
    expect(await vault.read((p) => p.items)).toEqual({ k: 'initial' });

    mem.setFailSync(null);
    mem.closeSpy.mockClear();
    mem.unlinkSpy.mockClear();

    mem.setFailRename(makeErrno('EIO', 'EIO: rename failed'));
    await expect(vault.mutate(() => ({ items: { k: 'after-rename-fail' } }))).rejects.toThrow(
      'EIO'
    );
    expect(mem.closeSpy).toHaveBeenCalledTimes(1);
    expect(mem.unlinkSpy).toHaveBeenCalledTimes(1);
    expect(await vault.read((p) => p.items)).toEqual({ k: 'initial' });
  });

  it('preserves single-close handle ownership and unlinks tmpPath when primary handle.close() rejects', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/close-reject-vault.enc';
    const initialBytes = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 1, items: { k: 'before-close-fail' } })
    );
    const mem = createMemoryFs({ [filePath]: initialBytes });

    let createdTmpPath = '';
    const handleClose = vi.fn(async () => {
      throw makeErrno('EIO', 'EIO on close');
    });
    const rename = vi.fn(async () => {});
    const unlink = vi.fn(async (target: string) => {
      mem.files.delete(path.normalize(target));
    });

    const fsPromises: SecretStoreFsPromises = {
      ...mem.fsPromises,
      open: (async (target: string) => {
        createdTmpPath = target;
        mem.files.set(path.normalize(target), Buffer.alloc(0));
        return {
          writeFile: async () => {},
          sync: async () => {},
          close: handleClose,
        };
      }) as unknown as SecretStoreFsPromises['open'],
      rename: rename as unknown as SecretStoreFsPromises['rename'],
      unlink: unlink as unknown as SecretStoreFsPromises['unlink'],
    };

    const vault = createVault({ safeStorage, filePath, fsPromises });

    await expect(vault.mutate(() => ({ items: { k: 'mutated' } }))).rejects.toThrow('EIO on close');
    expect(handleClose).toHaveBeenCalledTimes(1);
    expect(unlink).toHaveBeenCalledWith(createdTmpPath);
    expect(rename).not.toHaveBeenCalled();
    expect(await vault.read((p) => p.items)).toEqual({ k: 'before-close-fail' });
  });

  it.each([
    {
      label: 'async handle.close() rejection (EBADF)',
      makeCloseSpy: () =>
        vi.fn(async () => {
          throw makeErrno('EBADF', 'EBADF: bad file descriptor');
        }),
    },
    {
      label: 'synchronous handle.close() throw',
      makeCloseSpy: () =>
        vi.fn(() => {
          throw new Error('sync close fail');
        }),
    },
  ])(
    'preserves primary ENOSPC error with zero unhandledRejection on dual-fault rollback ($label)',
    async ({ makeCloseSpy }) => {
      const safeStorage = createFakeSafeStorage(true);
      const filePath = '/tmp/dual-fault-vault.enc';
      const initialBytes = safeStorage.encryptString(
        JSON.stringify({ schemaVersion: 1, items: { k: 'prior-value' } })
      );
      const mem = createMemoryFs({ [filePath]: initialBytes });

      let createdTmpPath = '';
      const handleClose = makeCloseSpy();
      const rename = vi.fn(async () => {});
      const unlink = vi.fn(async (target: string) => {
        mem.files.delete(path.normalize(target));
      });

      const fsPromises: SecretStoreFsPromises = {
        ...mem.fsPromises,
        open: (async (target: string) => {
          createdTmpPath = target;
          mem.files.set(path.normalize(target), Buffer.alloc(0));
          return {
            writeFile: async () => {},
            sync: async () => {
              throw makeErrno('ENOSPC', 'ENOSPC: no space left on device');
            },
            close: handleClose,
          };
        }) as unknown as SecretStoreFsPromises['open'],
        rename: rename as unknown as SecretStoreFsPromises['rename'],
        unlink: unlink as unknown as SecretStoreFsPromises['unlink'],
      };

      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      try {
        const vault = createVault({ safeStorage, filePath, fsPromises });
        await expect(vault.mutate(() => ({ items: { k: 'should-rollback' } }))).rejects.toMatchObject(
          {
            code: 'ENOSPC',
          }
        );

        expect(handleClose).toHaveBeenCalledTimes(1);
        expect(unlink).toHaveBeenCalledTimes(1);
        expect(unlink).toHaveBeenCalledWith(createdTmpPath);
        expect(rename).not.toHaveBeenCalled();
        expect(await vault.read((p) => p.items)).toEqual({ k: 'prior-value' });

        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    }
  );

  it('does not unlink tmpPath when pre-open fails with EEXIST (tmpCreated ownership guard)', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/eexist-vault.enc';
    const initialBytes = safeStorage.encryptString(
      JSON.stringify({ schemaVersion: 1, items: { k: 'untouched' } })
    );
    const mem = createMemoryFs({ [filePath]: initialBytes });

    const unlink = vi.fn(async () => {});
    const fsPromises: SecretStoreFsPromises = {
      ...mem.fsPromises,
      open: (async () => {
        throw makeErrno('EEXIST', 'EEXIST: temp file already exists');
      }) as unknown as SecretStoreFsPromises['open'],
      unlink: unlink as unknown as SecretStoreFsPromises['unlink'],
    };

    const vault = createVault({ safeStorage, filePath, fsPromises });

    await expect(vault.mutate(() => ({ items: { k: 'new' } }))).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(unlink).not.toHaveBeenCalled();
    expect(await vault.read((p) => p.items)).toEqual({ k: 'untouched' });
  });

  it('isolates exceptions thrown by onQuarantineWarning and default console.warn during corrupt recovery', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/corrupt-warning-throws.enc';

    const memCustom = createMemoryFs({ [filePath]: Buffer.from('NOT_VALID') });
    const vaultCustom = createVault({
      safeStorage,
      filePath,
      fsPromises: memCustom.fsPromises,
      nowProvider: () => 1700000000001,
      onQuarantineWarning: () => {
        throw new Error('warning callback exploded');
      },
    });
    expect(await vaultCustom.read((p) => p.items)).toEqual({});

    const memDefault = createMemoryFs({ [filePath]: Buffer.from('NOT_VALID') });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('console.warn exploded');
    });
    const vaultDefault = createVault({
      safeStorage,
      filePath,
      fsPromises: memDefault.fsPromises,
      nowProvider: () => 1700000000002,
    });
    expect(await vaultDefault.read((p) => p.items)).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'array root', rawJson: '[]' },
    { label: 'null root', rawJson: 'null' },
    { label: 'string root', rawJson: '"str"' },
    { label: 'missing schemaVersion', rawJson: '{"items":{}}' },
    { label: 'schemaVersion 0', rawJson: '{"schemaVersion":0,"items":{}}' },
    { label: 'schemaVersion -1', rawJson: '{"schemaVersion":-1,"items":{}}' },
    { label: 'schemaVersion 1.5', rawJson: '{"schemaVersion":1.5,"items":{}}' },
    { label: 'schemaVersion "1"', rawJson: '{"schemaVersion":"1","items":{}}' },
  ])('quarantines invalid envelope ($label) and resets to emptyPayload', async ({ rawJson }) => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/invalid-envelope.enc';
    const mem = createMemoryFs({
      [filePath]: safeStorage.encryptString(rawJson),
    });
    const warnings: EncryptedJsonVaultQuarantineWarningInfo[] = [];

    const vault = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
      nowProvider: () => 1700000000500,
      onQuarantineWarning: (info) => warnings.push(info),
    });

    expect(await vault.read((p) => p.items)).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0].quarantineFailed).toBe(false);
    expect(mem.files.has(path.normalize(filePath))).toBe(false);
    const normPrefix = path.normalize(`${filePath}.corrupt.1700000000500`);
    const quarantinedKeys = [...mem.files.keys()].filter(
      (k) => k.startsWith(`${normPrefix}.`) && /^[1-9]\d*$/.test(k.slice(normPrefix.length + 1))
    );
    expect(quarantinedKeys).toHaveLength(1);
  });

  it('does not leak decrypted malformed JSON secret canary through onQuarantineWarning or default console.warn', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/malformed-canary.enc';
    const canary = 'sk-CANARY-SECRET-9999';
    const malformedPayload = safeStorage.encryptString(
      `{"schemaVersion":1,"keys":{"openai":${canary}}}`
    );

    // Instance 1: custom onQuarantineWarning spy
    const mem1 = createMemoryFs({ [filePath]: malformedPayload });
    const receivedWarnings: EncryptedJsonVaultQuarantineWarningInfo[] = [];
    const vault1 = createVault({
      safeStorage,
      filePath,
      fsPromises: mem1.fsPromises,
      nowProvider: () => 1700000000700,
      onQuarantineWarning: (info) => receivedWarnings.push(info),
    });

    expect(await vault1.read((p) => p.items)).toEqual({});
    expect(receivedWarnings).toHaveLength(1);
    const causeChain1 = extractSanitizedCauseChain(receivedWarnings[0].error);
    expect(JSON.stringify(causeChain1)).toContain('Vault JSON payload is malformed');
    expect(String(receivedWarnings[0].error)).not.toContain(canary);
    expect(JSON.stringify(causeChain1)).not.toContain(canary);

    // Instance 2: default console.warn sink
    const mem2 = createMemoryFs({ [filePath]: malformedPayload });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const vault2 = createVault({
      safeStorage,
      filePath,
      fsPromises: mem2.fsPromises,
      nowProvider: () => 1700000000700,
    });

    expect(await vault2.read((p) => p.items)).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const serializedWarn = JSON.stringify(warnSpy.mock.calls);
    expect(serializedWarn).toContain('Vault JSON payload is malformed');
    expect(serializedWarn).not.toContain(canary);
  });

  it('assigns strictly increasing monotonic quarantine sequences across sequential instances under a fixed nowProvider', async () => {
    const safeStorage = createFakeSafeStorage(true);
    const filePath = '/tmp/seq-vault.enc';
    const fixedNow = () => 1700000000800;
    const payload1 = Buffer.from('CORRUPT_PAYLOAD_ONE');
    const payload2 = Buffer.from('CORRUPT_PAYLOAD_TWO');

    const mem = createMemoryFs({ [filePath]: payload1 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const vault1 = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
      nowProvider: fixedNow,
    });
    expect(await vault1.read((p) => p.items)).toEqual({});

    // Re-corrupt same path under identical timestamp
    mem.files.set(path.normalize(filePath), payload2);

    const vault2 = createVault({
      safeStorage,
      filePath,
      fsPromises: mem.fsPromises,
      nowProvider: fixedNow,
    });
    expect(await vault2.read((p) => p.items)).toEqual({});

    const normPrefix = path.normalize(`${filePath}.corrupt.1700000000800`);
    const quarantined = [...mem.files.entries()]
      .filter(([k]) => k.startsWith(`${normPrefix}.`))
      .map(([k, buf]) => ({
        seq: Number(k.slice(normPrefix.length + 1)),
        content: buf.toString('utf8'),
      }))
      .sort((a, b) => a.seq - b.seq);

    expect(quarantined).toHaveLength(2);
    expect(quarantined[1].seq).toBeGreaterThan(quarantined[0].seq);
    expect(quarantined[0].content).toBe('CORRUPT_PAYLOAD_ONE');
    expect(quarantined[1].content).toBe('CORRUPT_PAYLOAD_TWO');
  });

  it('sanitizes dual-cause errors (info.error and info.quarantineError) when quarantine rename fails', async () => {
    const filePath = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\vault.enc';
    const failingSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: () => {
        throw new Error('Decrypt failed for C:\\Users\\bob\\keychain');
      },
    };
    const nonRetryableRenameError = makeErrno(
      'EIO',
      'EIO renaming C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\vault.enc'
    );

    // Instance A: custom onQuarantineWarning spy
    const memA = createMemoryFs({ [filePath]: Buffer.from('UNDECRYPTABLE_BYTES') });
    memA.setFailRename(nonRetryableRenameError);
    const warningsA: EncryptedJsonVaultQuarantineWarningInfo[] = [];
    const vaultA = createVault({
      safeStorage: failingSafeStorage,
      filePath,
      fsPromises: memA.fsPromises,
      nowProvider: () => 1700000000900,
      onQuarantineWarning: (info) => warningsA.push(info),
    });

    expect(await vaultA.read((p) => p.items)).toEqual({});
    expect(warningsA).toHaveLength(1);
    expect(warningsA[0].quarantineFailed).toBe(true);
    expect(warningsA[0].quarantineError).toBeDefined();
    expect(warningsA[0].filePath).toContain('<USER_DIR>');
    expect(warningsA[0].corruptPath).toContain('<USER_DIR>');
    expect(warningsA[0].filePath).not.toContain('alice');
    expect(warningsA[0].corruptPath).not.toContain('alice');

    // Instance B: default console.warn sink
    const memB = createMemoryFs({ [filePath]: Buffer.from('UNDECRYPTABLE_BYTES') });
    memB.setFailRename(nonRetryableRenameError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const vaultB = createVault({
      safeStorage: failingSafeStorage,
      filePath,
      fsPromises: memB.fsPromises,
      nowProvider: () => 1700000000901,
    });

    expect(await vaultB.read((p) => p.items)).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).toContain('Decrypt failed for <USER_DIR>');
    expect(serialized).toContain('EIO renaming <USER_DIR>');
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('bob');
  });
});
