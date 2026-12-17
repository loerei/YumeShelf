import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  buildIconCacheFingerprint,
  createIconCacheStore,
  ICON_CACHE_VERSION,
  normalizeExecutablePath,
  resolveCachePaths,
  type CacheAppInterface,
  type IconCacheFileHandle,
  type IconCacheFs,
  type IconCacheState,
} from './cache';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface VirtualFsContext {
  app: CacheAppInterface;
  cacheDir: string;
  indexFile: string;
  files: Map<string, Buffer | string>;
  statsByPath: Map<string, { size: number; mtimeMs: number }>;
  fs: IconCacheFs;
  mkdirSpy: Mock<IconCacheFs['mkdir']>;
  readFileSpy: Mock<IconCacheFs['readFile']>;
  readdirSpy: Mock<IconCacheFs['readdir']>;
  statSpy: Mock<IconCacheFs['stat']>;
  unlinkSpy: Mock<IconCacheFs['unlink']>;
  writeFileSpy: Mock<IconCacheFs['writeFile']>;
  renameSpy: Mock<IconCacheFs['rename']>;
}

function createVirtualFs(userDataDir = '/virtual/userData'): VirtualFsContext {
  const app: CacheAppInterface = {
    getPath: () => userDataDir,
  };
  const { cacheDir, indexFile } = resolveCachePaths(app);
  const files = new Map<string, Buffer | string>();
  const statsByPath = new Map<string, { size: number; mtimeMs: number }>();

  const normKey = (p: string) => path.resolve(p);

  const mkdirSpy = vi.fn(async () => undefined);
  const readFileSpy = vi.fn(async (filePath: string, encoding?: BufferEncoding) => {
    const data = files.get(normKey(filePath));
    if (data === undefined) {
      throw Object.assign(new Error(`ENOENT: no such file ${filePath}`), { code: 'ENOENT' });
    }
    if (encoding !== undefined) {
      return Buffer.isBuffer(data) ? data.toString(encoding) : data;
    }
    return Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  });
  const readdirSpy = vi.fn(async (dirPath: string) => {
    const resolvedDir = normKey(dirPath);
    const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
    const entries: string[] = [];
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        if (!rest.includes(path.sep) && !rest.includes('/')) {
          entries.push(rest);
        }
      }
    }
    return entries;
  });
  const statSpy = vi.fn(async (targetPath: string) => {
    const s = statsByPath.get(normalizeExecutablePath(targetPath)) ?? statsByPath.get(targetPath);
    if (!s) {
      throw Object.assign(new Error(`ENOENT: stat ${targetPath}`), { code: 'ENOENT' });
    }
    return s;
  });
  const unlinkSpy = vi.fn(async (targetPath: string) => {
    const key = normKey(targetPath);
    if (!files.has(key)) {
      throw Object.assign(new Error(`ENOENT: unlink ${targetPath}`), { code: 'ENOENT' });
    }
    files.delete(key);
  });
  const writeFileSpy = vi.fn(async (targetPath: string, data: string | Uint8Array) => {
    files.set(
      normKey(targetPath),
      typeof data === 'string' ? data : Buffer.from(data)
    );
  });
  const renameSpy = vi.fn(async (oldPath: string, newPath: string) => {
    const oldKey = normKey(oldPath);
    const data = files.get(oldKey);
    if (data === undefined) {
      throw Object.assign(new Error(`ENOENT: rename ${oldPath}`), { code: 'ENOENT' });
    }
    files.delete(oldKey);
    files.set(normKey(newPath), data);
  });

  const fsImpl: IconCacheFs = {
    mkdir: mkdirSpy,
    readFile: readFileSpy,
    readdir: readdirSpy,
    stat: statSpy,
    unlink: unlinkSpy,
    writeFile: writeFileSpy,
    rename: renameSpy,
  };

  return {
    app,
    cacheDir,
    indexFile,
    files,
    statsByPath,
    fs: fsImpl,
    mkdirSpy,
    readFileSpy,
    readdirSpy,
    statSpy,
    unlinkSpy,
    writeFileSpy,
    renameSpy,
  };
}

describe('IconCacheStore', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('(a) coalesces concurrent writes during flush() and dispose(), and enforces single-flight dispose()', async () => {
    const vfs = createVirtualFs();
    const write1Started = createDeferred<void>();
    const releaseWrite1 = createDeferred<void>();
    const write2Started = createDeferred<void>();
    const releaseWrite2 = createDeferred<void>();
    let renameCallCount = 0;

    const renameImpl = vi.fn(async (src: string, dest: string) => {
      renameCallCount += 1;
      if (renameCallCount === 1) {
        write1Started.resolve();
        await releaseWrite1.promise;
      } else if (renameCallCount === 2) {
        write2Started.resolve();
        await releaseWrite2.promise;
      }
      await vfs.fs.rename(src, dest);
    });

    const store = createIconCacheStore({ fs: vfs.fs, resilientRename: renameImpl });

    const state: IconCacheState = {
      version: ICON_CACHE_VERSION,
      entriesByPath: {
        'C:\\Games\\A\\game.exe': {
          fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          fileName: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
          size: 100,
          mtimeMs: 1000,
          cachedAtMs: 1000,
        },
      },
    };

    const save1Promise = store.saveIconCacheState(vfs.app, state);
    await write1Started.promise;

    state.entriesByPath['C:\\Games\\B\\game.exe'] = {
      fingerprint: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      fileName: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
      size: 200,
      mtimeMs: 2000,
      cachedAtMs: 2000,
    };
    store.scheduleSaveIconCacheState(vfs.app, state, 300);

    let flushSettled = false;
    const flushPromise = store.flush(vfs.app).then(() => {
      flushSettled = true;
    });

    await flushMicrotasks();
    expect(flushSettled).toBe(false);

    releaseWrite1.resolve();
    await write2Started.promise;
    await flushMicrotasks();
    expect(flushSettled).toBe(false);

    releaseWrite2.resolve();
    await Promise.all([save1Promise, flushPromise]);
    expect(flushSettled).toBe(true);

    const persistedRaw = vfs.files.get(path.resolve(vfs.indexFile));
    expect(typeof persistedRaw).toBe('string');
    const persisted = JSON.parse(persistedRaw as string) as IconCacheState;
    expect(Object.keys(persisted.entriesByPath)).toEqual([
      'C:\\Games\\A\\game.exe',
      'C:\\Games\\B\\game.exe',
    ]);

    // Single-flight synchronous double-dispose identity and _resetForTesting() clearing
    const renameSingleFlight = vi.fn(async (src: string, dest: string) => {
      await vfs.fs.rename(src, dest);
    });
    const store2 = createIconCacheStore({ fs: vfs.fs, resilientRename: renameSingleFlight });
    store2.scheduleSaveIconCacheState(vfs.app, state, 300);

    const p1 = store2.dispose(vfs.app);
    const p2 = store2.dispose(vfs.app);
    expect(p1).toBe(p2);
    await Promise.all([p1, p2]);
    expect(renameSingleFlight).toHaveBeenCalledTimes(1);

    store2._resetForTesting();
    const pAfterReset = store2.dispose(vfs.app);
    expect(pAfterReset).not.toBe(p1);
    await pAfterReset;
  });

  it('(b) drains inFlightStores, handles sync/async store errors without unhandledRejection, and drains mid-version-reset iconCacheStatePromise', async () => {
    vi.useFakeTimers();
    const vfs = createVirtualFs();
    const exePath = normalizeExecutablePath('/games/a/app.bin');
    vfs.statsByPath.set(exePath, { size: 512, mtimeMs: 12345 });

    const pngWriteStarted = createDeferred<void>();
    const releasePngWrite = createDeferred<void>();

    const customFs: Partial<IconCacheFs> = {
      ...vfs.fs,
      writeFile: vi.fn(async (targetPath: string, data: string | Uint8Array) => {
        if (targetPath.endsWith('.png')) {
          pngWriteStarted.resolve();
          await releasePngWrite.promise;
        }
        await vfs.fs.writeFile(targetPath, data);
      }),
    };

    const store = createIconCacheStore({ fs: customFs });
    const storePromise = store.storeHighResIconInCache(vfs.app, exePath, Buffer.from('png-data'));
    await pngWriteStarted.promise;

    let flushSettled = false;
    const flushPromise = store.flush(vfs.app).then(() => {
      flushSettled = true;
    });

    await flushMicrotasks();
    expect(flushSettled).toBe(false);

    releasePngWrite.resolve();
    await Promise.all([storePromise, flushPromise]);
    expect(flushSettled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const persisted = JSON.parse(vfs.files.get(path.resolve(vfs.indexFile)) as string) as IconCacheState;
    expect(persisted.entriesByPath[exePath]).toBeDefined();

    // Sync throw in app.getPath & async writeFile rejection settle flush() cleanly without unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const storeErr = createIconCacheStore({
        fs: {
          ...vfs.fs,
          writeFile: vi.fn().mockRejectedValue(new Error('disk full')),
        },
      });
      const throwingApp: CacheAppInterface = {
        getPath: () => {
          throw new Error('sync getPath boom');
        },
      };
      await expect(
        storeErr.storeHighResIconInCache(throwingApp, exePath, Buffer.from('x'))
      ).rejects.toThrow('sync getPath boom');
      await expect(
        storeErr.storeHighResIconInCache(vfs.app, exePath, Buffer.from('y'))
      ).rejects.toThrow('disk full');
      await expect(storeErr.flush(vfs.app)).resolves.toBeUndefined();
      await flushMicrotasks();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // Mid-version-reset iconCacheStatePromise draining under fake timers
    const vfs2 = createVirtualFs('/virtual/v1-reset');
    vfs2.files.set(
      path.resolve(vfs2.indexFile),
      JSON.stringify({ version: 1, entriesByPath: {} })
    );
    const orphanPng = path.join(vfs2.cacheDir, '0123456789abcdef0123456789abcdef01234567.png');
    vfs2.files.set(path.resolve(orphanPng), Buffer.from('old'));

    const readdirStarted = createDeferred<void>();
    const releaseReaddir = createDeferred<string[]>();
    const storeV1 = createIconCacheStore({
      fs: {
        ...vfs2.fs,
        readdir: vi.fn(async () => {
          readdirStarted.resolve();
          return releaseReaddir.promise;
        }),
      },
    });

    const loadPromise = storeV1.loadIconCacheState(vfs2.app);
    await readdirStarted.promise;

    let disposeSettled = false;
    const disposePromise = storeV1.dispose(vfs2.app).then(() => {
      disposeSettled = true;
    });
    await flushMicrotasks();
    expect(disposeSettled).toBe(false);

    releaseReaddir.resolve(['index.json', '0123456789abcdef0123456789abcdef01234567.png']);
    await Promise.all([loadPromise, disposePromise]);
    expect(disposeSettled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const resetIndex = JSON.parse(vfs2.files.get(path.resolve(vfs2.indexFile)) as string) as IconCacheState;
    expect(resetIndex).toEqual({ version: ICON_CACHE_VERSION, entriesByPath: {} });
  });

  it('(c) flush() on a clean store with zero pending mutations performs zero disk writes', async () => {
    const vfs = createVirtualFs();
    const store = createIconCacheStore({ fs: vfs.fs });
    await store.flush(vfs.app);
    expect(vfs.writeFileSpy).not.toHaveBeenCalled();
    expect(vfs.renameSpy).not.toHaveBeenCalled();
    expect(vfs.mkdirSpy).not.toHaveBeenCalled();
  });

  it('(d) open-capable FS calls handle.sync() and handle.close() before resilientRename', async () => {
    const vfs = createVirtualFs();
    const callOrder: string[] = [];
    const handleWriteFile = vi.fn(async (data: string | Uint8Array) => {
      callOrder.push('writeFile');
      expect(typeof data).toBe('string');
    });
    const handleSync = vi.fn(async () => {
      callOrder.push('sync');
    });
    const handleClose = vi.fn(async () => {
      callOrder.push('close');
    });
    const openSpy = vi.fn(async (_targetPath: string, flags: string): Promise<IconCacheFileHandle> => {
      callOrder.push(`open:${flags}`);
      return {
        writeFile: handleWriteFile,
        sync: handleSync,
        close: handleClose,
      };
    });
    const renameSpy = vi.fn(async () => {
      callOrder.push('rename');
    });

    const store = createIconCacheStore({
      fs: { ...vfs.fs, open: openSpy },
      resilientRename: renameSpy,
    });
    await store.saveIconCacheState(vfs.app, { version: ICON_CACHE_VERSION, entriesByPath: {} });

    expect(callOrder).toEqual(['open:wx', 'writeFile', 'sync', 'close', 'rename']);
    expect(handleSync).toHaveBeenCalledTimes(1);
    expect(handleClose).toHaveBeenCalledTimes(1);
    expect(renameSpy).toHaveBeenCalledTimes(1);
  });

  it('(e) cleans up exact .tmp path and logs sanitized errorChain on writeFile, rename, and primary handle.close() rejections', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const userApp: CacheAppInterface = {
      getPath: () => 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf',
    };
    const state: IconCacheState = { version: ICON_CACHE_VERSION, entriesByPath: {} };

    // 1. writeFile rejection
    {
      const vfs = createVirtualFs('C:\\Users\\alice\\AppData\\Roaming\\YumeShelf');
      let capturedTemp = '';
      const unlinkSpy = vi.fn(async () => undefined);
      const store = createIconCacheStore({
        fs: {
          ...vfs.fs,
          writeFile: vi.fn(async (targetPath: string) => {
            capturedTemp = targetPath;
            throw Object.assign(new Error('ENOSPC writing C:\\Users\\alice\\index.tmp'), { code: 'ENOSPC' });
          }),
          unlink: unlinkSpy,
        },
      });
      await store.saveIconCacheState(userApp, state);
      expect(capturedTemp).toMatch(/\.tmp$/);
      expect(unlinkSpy).toHaveBeenCalledWith(capturedTemp);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(errorSpy.mock.calls[0]);
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
      expect(serialized).toContain('ENOSPC');
    }

    // 2. resilientRename rejection
    errorSpy.mockClear();
    {
      const vfs = createVirtualFs('C:\\Users\\alice\\AppData\\Roaming\\YumeShelf');
      let capturedTemp = '';
      const unlinkSpy = vi.fn(async () => undefined);
      const store = createIconCacheStore({
        fs: {
          ...vfs.fs,
          writeFile: vi.fn(async (targetPath: string, data: string | Uint8Array) => {
            capturedTemp = targetPath;
            await vfs.fs.writeFile(targetPath, data);
          }),
          unlink: unlinkSpy,
        },
        resilientRename: vi.fn(async () => {
          throw Object.assign(new Error('EPERM renaming C:\\Users\\alice\\index.tmp'), { code: 'EPERM' });
        }),
      });
      await store.saveIconCacheState(userApp, state);
      expect(unlinkSpy).toHaveBeenCalledWith(capturedTemp);
      const serialized = JSON.stringify(errorSpy.mock.calls[0]);
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
      expect(serialized).toContain('EPERM');
    }

    // 3. primary handle.close() rejection (single-close ownership transfer)
    errorSpy.mockClear();
    {
      const vfs = createVirtualFs('C:\\Users\\alice\\AppData\\Roaming\\YumeShelf');
      let capturedTemp = '';
      const handleClose = vi.fn(async () => {
        throw Object.assign(new Error('EIO closing C:\\Users\\alice\\index.tmp'), { code: 'EIO' });
      });
      const unlinkSpy = vi.fn(async () => undefined);
      const renameSpy = vi.fn(async () => undefined);
      const store = createIconCacheStore({
        fs: {
          ...vfs.fs,
          open: vi.fn(async (targetPath: string): Promise<IconCacheFileHandle> => {
            capturedTemp = targetPath;
            return {
              writeFile: vi.fn(async () => undefined),
              sync: vi.fn(async () => undefined),
              close: handleClose,
            };
          }),
          unlink: unlinkSpy,
        },
        resilientRename: renameSpy,
      });
      await store.saveIconCacheState(userApp, state);
      expect(handleClose).toHaveBeenCalledTimes(1);
      expect(unlinkSpy).toHaveBeenCalledWith(capturedTemp);
      expect(renameSpy).not.toHaveBeenCalled();
      const serialized = JSON.stringify(errorSpy.mock.calls[0]);
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
      expect(serialized).toContain('EIO');
    }
  });

  it('(f) enforces untrusted index.json ingress parsing, same-fileName refCount stability, awaited eviction drain, and SyntaxError vs ENOENT/EACCES handling', async () => {
    vi.useFakeTimers();

    // Malformed entriesByPath ("corrupt" and []) hydrate cleanly
    for (const badEntries of ['corrupt', []]) {
      const vfs = createVirtualFs('/virtual/malformed');
      vfs.files.set(
        path.resolve(vfs.indexFile),
        JSON.stringify({ version: ICON_CACHE_VERSION, entriesByPath: badEntries })
      );
      const store = createIconCacheStore({ fs: vfs.fs });
      const loaded = await store.loadIconCacheState(vfs.app);
      expect(loaded).toEqual({ version: ICON_CACHE_VERSION, entriesByPath: {} });
    }

    // Seeded untrusted index.json + (i) same-fileName re-store + (ii) awaited eviction drain
    {
      const vfs = createVirtualFs('/virtual/ingress');
      const pathA = normalizeExecutablePath('/games/ingress/gameA.exe');
      const statsA1 = { size: 100, mtimeMs: 1000 };
      const fpA1 = buildIconCacheFingerprint(pathA, statsA1);
      const fileA1 = `${fpA1}.png`;
      vfs.statsByPath.set(pathA, statsA1);
      vfs.files.set(path.resolve(vfs.cacheDir, fileA1), Buffer.from('png-a1'));

      const rawIndex = `{"version":${ICON_CACHE_VERSION},"entriesByPath":{` +
        `${JSON.stringify(pathA)}:{"fingerprint":${JSON.stringify(fpA1)},"fileName":${JSON.stringify(fileA1)},"size":100,"mtimeMs":1000,"cachedAtMs":1000,"unexpected":"drop-me"},` +
        `"/games/tampered.exe":{"fingerprint":${JSON.stringify(fpA1)},"fileName":"../secret.txt","size":10,"mtimeMs":10,"cachedAtMs":10},` +
        `"/games/malformed.exe":{"fingerprint":"not-hex","fileName":${JSON.stringify(fileA1)},"size":10,"mtimeMs":10,"cachedAtMs":10},` +
        `"__proto__":{"fingerprint":${JSON.stringify(fpA1)},"fileName":${JSON.stringify(fileA1)},"size":10,"mtimeMs":10,"cachedAtMs":10}` +
        `}}`;
      vfs.files.set(path.resolve(vfs.indexFile), rawIndex);

      const unlinkStarted = createDeferred<void>();
      const releaseUnlink = createDeferred<void>();
      let deferUnlink = false;

      const unlinkSpy = vi.fn(async (targetPath: string) => {
        if (deferUnlink && targetPath.endsWith(fileA1)) {
          unlinkStarted.resolve();
          await releaseUnlink.promise;
          return;
        }
        await vfs.fs.unlink(targetPath);
      });

      const store = createIconCacheStore({ fs: { ...vfs.fs, unlink: unlinkSpy } });
      const loaded = await store.loadIconCacheState(vfs.app);

      expect(Object.keys(loaded.entriesByPath)).toEqual([pathA]);
      expect(loaded.entriesByPath[pathA]).toEqual({
        fingerprint: fpA1,
        fileName: fileA1,
        size: 100,
        mtimeMs: 1000,
        cachedAtMs: 1000,
      });
      expect('unexpected' in loaded.entriesByPath[pathA]).toBe(false);
      expect(({} as Record<string, unknown>).fingerprint).toBeUndefined();

      // (i) Same-fileName re-store does not inflate refCountByFileName or unlink
      await store.storeHighResIconInCache(vfs.app, pathA, Buffer.from('png-a1-rewrite'));
      expect(unlinkSpy).not.toHaveBeenCalled();

      // (ii) Changed stats evicts fileA1 and awaits unlink inside inFlightStores / dispose()
      const statsA2 = { size: 200, mtimeMs: 2000 };
      const fpA2 = buildIconCacheFingerprint(pathA, statsA2);
      const fileA2 = `${fpA2}.png`;
      vfs.statsByPath.set(pathA, statsA2);
      deferUnlink = true;

      const expectedPngB = Buffer.from('png-a2');
      let storeSettled = false;
      let disposeSettled = false;

      const storePromise = store.storeHighResIconInCache(vfs.app, pathA, expectedPngB).then((res) => {
        storeSettled = true;
        return res;
      });
      const disposePromise = store.dispose(vfs.app).then(() => {
        disposeSettled = true;
      });

      await unlinkStarted.promise;
      await flushMicrotasks();
      expect(storeSettled).toBe(false);
      expect(disposeSettled).toBe(false);

      releaseUnlink.reject(Object.assign(new Error('EACCES unlink'), { code: 'EACCES' }));
      const [storedBuf] = await Promise.all([storePromise, disposePromise]);

      expect(storedBuf?.equals(expectedPngB)).toBe(true);
      expect(disposeSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      const persisted = JSON.parse(vfs.files.get(path.resolve(vfs.indexFile)) as string) as IconCacheState;
      expect(persisted.entriesByPath[pathA]?.fileName).toBe(fileA2);
    }

    // (iii) SyntaxError vs ENOENT / EACCES corrupt-index handling
    {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const aliceUserData = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf';
      const vfsCorrupt = createVirtualFs(aliceUserData);
      const orphanName = '0123456789abcdef0123456789abcdef01234567.png';
      const orphanPath = path.join(vfsCorrupt.cacheDir, orphanName);
      vfsCorrupt.files.set(path.resolve(vfsCorrupt.indexFile), '{truncated');
      vfsCorrupt.files.set(path.resolve(orphanPath), Buffer.from('orphan'));

      const storeCorrupt = createIconCacheStore({ fs: vfsCorrupt.fs });
      const stateCorrupt = await storeCorrupt.loadIconCacheState(vfsCorrupt.app);
      expect(stateCorrupt).toEqual({ version: ICON_CACHE_VERSION, entriesByPath: {} });
      expect(vfsCorrupt.unlinkSpy).toHaveBeenCalledTimes(1);
      expect(vfsCorrupt.unlinkSpy).toHaveBeenCalledWith(orphanPath);
      await storeCorrupt.flush(vfsCorrupt.app);
      expect(JSON.parse(vfsCorrupt.files.get(path.resolve(vfsCorrupt.indexFile)) as string)).toEqual({
        version: ICON_CACHE_VERSION,
        entriesByPath: {},
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][CACHE] Corrupt icon cache index detected; resetting cache:');
      const corruptWarnSerialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(corruptWarnSerialized).toContain('<USER_DIR>');
      expect(corruptWarnSerialized).not.toContain('alice');

      // ENOENT: no unlink, no console.warn
      warnSpy.mockClear();
      const vfsEnoent = createVirtualFs(aliceUserData);
      vfsEnoent.files.set(path.resolve(vfsEnoent.cacheDir, orphanName), Buffer.from('keep-me'));
      const storeEnoent = createIconCacheStore({ fs: vfsEnoent.fs });
      const stateEnoent = await storeEnoent.loadIconCacheState(vfsEnoent.app);
      expect(stateEnoent).toEqual({ version: ICON_CACHE_VERSION, entriesByPath: {} });
      expect(vfsEnoent.unlinkSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();

      // Transient EACCES: no unlink, no corrupt-index warning, emits sanitized read-failure warning
      warnSpy.mockClear();
      const vfsEacces = createVirtualFs(aliceUserData);
      vfsEacces.files.set(path.resolve(vfsEacces.cacheDir, orphanName), Buffer.from('keep-me'));
      const storeEacces = createIconCacheStore({
        fs: {
          ...vfsEacces.fs,
          readFile: vi.fn().mockRejectedValue(
            Object.assign(
              new Error('EACCES reading C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\high-res-icon-cache\\index.json'),
              { code: 'EACCES' }
            )
          ),
        },
      });
      const stateEacces = await storeEacces.loadIconCacheState(vfsEacces.app);
      expect(stateEacces).toEqual({ version: ICON_CACHE_VERSION, entriesByPath: {} });
      expect(vfsEacces.unlinkSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe(
        '[MAIN][CACHE] Failed to read icon cache index; using empty in-memory cache:'
      );
      const eaccesSerialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(eaccesSerialized).not.toContain('Corrupt icon cache index detected');
      expect(eaccesSerialized).toContain('EACCES');
      expect(eaccesSerialized).toContain('<USER_DIR>');
      expect(eaccesSerialized).not.toContain('alice');
    }
  });

  it.each([
    { label: 'v1 version mismatch', indexContent: JSON.stringify({ version: 1, entriesByPath: {} }) },
    { label: 'SyntaxError corrupt JSON', indexContent: '{truncated' },
  ])(
    '(f)(iv) serializes concurrent storeHighResIconInCache until post-sweep commit ($label)',
    async ({ indexContent }) => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const vfs = createVirtualFs('/virtual/sweep-serialize');
      const orphanName = '0123456789abcdef0123456789abcdef01234567.png';
      const orphanPath = path.join(vfs.cacheDir, orphanName);
      vfs.files.set(path.resolve(vfs.indexFile), indexContent);
      vfs.files.set(path.resolve(orphanPath), Buffer.from('old-orphan'));

      const gameB = normalizeExecutablePath('/games/gameB.exe');
      const statsB = { size: 333, mtimeMs: 4444 };
      const fpB = buildIconCacheFingerprint(gameB, statsB);
      const fileB = `${fpB}.png`;
      vfs.statsByPath.set(gameB, statsB);

      const readdirStarted = createDeferred<void>();
      const releaseReaddir = createDeferred<void>();
      const pngWritesForB: string[] = [];

      const store = createIconCacheStore({
        fs: {
          ...vfs.fs,
          readdir: vi.fn(async (dirPath: string) => {
            readdirStarted.resolve();
            await releaseReaddir.promise;
            return vfs.fs.readdir(dirPath);
          }),
          writeFile: vi.fn(async (targetPath: string, data: string | Uint8Array) => {
            if (targetPath.endsWith(fileB)) {
              pngWritesForB.push(targetPath);
            }
            await vfs.fs.writeFile(targetPath, data);
          }),
        },
      });

      const loadPromise = store.loadIconCacheState(vfs.app);
      await readdirStarted.promise;

      let storeSettled = false;
      const storePromise = store
        .storeHighResIconInCache(vfs.app, gameB, Buffer.from('fresh-game-b'))
        .then((res) => {
          storeSettled = true;
          return res;
        });

      await flushMicrotasks();
      expect(storeSettled).toBe(false);
      expect(pngWritesForB).toHaveLength(0);

      releaseReaddir.resolve();
      await Promise.all([loadPromise, storePromise]);
      await store.flush(vfs.app);

      expect(vfs.files.has(path.resolve(orphanPath))).toBe(false);
      expect(vfs.files.get(path.resolve(vfs.cacheDir, fileB))).toEqual(Buffer.from('fresh-game-b'));
      const persisted = JSON.parse(vfs.files.get(path.resolve(vfs.indexFile)) as string) as IconCacheState;
      expect(persisted.entriesByPath[gameB]?.fileName).toBe(fileB);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('(g) isolates iconCacheState, refCountByFileName eviction, and dispose() across concurrent store instances', async () => {
    vi.useFakeTimers();
    const vfsA = createVirtualFs('/virtual/storeA');
    const vfsB = createVirtualFs('/virtual/storeB');
    const exePath = normalizeExecutablePath('/games/shared/game.exe');
    const stats1 = { size: 100, mtimeMs: 1000 };
    const stats2 = { size: 200, mtimeMs: 2000 };
    const fp1 = buildIconCacheFingerprint(exePath, stats1);
    const file1 = `${fp1}.png`;

    vfsA.statsByPath.set(exePath, stats1);
    vfsB.statsByPath.set(exePath, stats1);

    const storeA = createIconCacheStore({ fs: vfsA.fs });
    const storeB = createIconCacheStore({ fs: vfsB.fs });

    // (i) store into storeA (unflushed) does not leak into storeB
    await storeA.storeHighResIconInCache(vfsA.app, exePath, Buffer.from('png-A'));
    expect(await storeB.tryGetCachedIconBuffer(vfsB.app, exePath)).toBeNull();

    // (ii) same (exePath, stats1) in both stores; replacing in storeA still evicts file1 in storeA
    await storeB.storeHighResIconInCache(vfsB.app, exePath, Buffer.from('png-B'));
    vfsA.statsByPath.set(exePath, stats2);
    await storeA.storeHighResIconInCache(vfsA.app, exePath, Buffer.from('png-A-v2'));
    expect(vfsA.unlinkSpy).toHaveBeenCalledWith(path.resolve(vfsA.cacheDir, file1));

    // (iii) disposing storeA does not affect storeB's timer or persistence
    await storeA.dispose(vfsA.app);
    vfsB.statsByPath.set(exePath, stats2);
    await storeB.storeHighResIconInCache(vfsB.app, exePath, Buffer.from('png-B-v2'));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await storeB.flush(vfsB.app);
    expect(vi.getTimerCount()).toBe(0);

    const persistedB = JSON.parse(vfsB.files.get(path.resolve(vfsB.indexFile)) as string) as IconCacheState;
    expect(persistedB.entriesByPath[exePath]?.size).toBe(200);
  });

  it('(i).1-2 decouples cache.ts from ./cropper and electron and stores rawBytes verbatim', async () => {
    const cacheSource = await fs.readFile(path.resolve(__dirname, 'cache.ts'), 'utf8');
    expect(cacheSource).not.toMatch(/(?:from|require\s*\()\s*['"]\.\/cropper['"]/);
    expect(cacheSource).not.toMatch(/(?:from|require\s*\()\s*['"]electron['"]/);
    expect(cacheSource).not.toContain('cropTransparentPaddingFromBuffer');

    const vfs = createVirtualFs('/virtual/verbatim');
    const exePath = normalizeExecutablePath('/games/verbatim/app.exe');
    vfs.statsByPath.set(exePath, { size: 77, mtimeMs: 888 });
    const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);

    const store = createIconCacheStore({ fs: vfs.fs });
    const returned = await store.storeHighResIconInCache(vfs.app, exePath, rawBytes, { source: 'test' });
    expect(returned).not.toBeNull();
    expect(returned?.equals(rawBytes)).toBe(true);

    const pngWriteCall = vfs.writeFileSpy.mock.calls.find(([target]) => String(target).endsWith('.png'));
    expect(pngWriteCall).toBeDefined();
    expect(Buffer.isBuffer(pngWriteCall?.[1]) && pngWriteCall[1].equals(rawBytes)).toBe(true);
    await store.dispose(vfs.app);
  });

  it('(j) isolates partial options.fs renameFs from host defaultIconCacheFs open/copyFile/chmod on EXDEV', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const vfs = createVirtualFs('/virtual/isolated');
    let capturedTemp = '';

    const partialFs: Partial<IconCacheFs> = {
      mkdir: vi.fn(async () => undefined),
      readFile: vfs.fs.readFile,
      readdir: vfs.fs.readdir,
      stat: vfs.fs.stat,
      writeFile: vi.fn(async (targetPath: string, data: string | Uint8Array) => {
        capturedTemp = targetPath;
        await vfs.fs.writeFile(targetPath, data);
      }),
      unlink: vfs.unlinkSpy,
      rename: vi.fn(async () => {
        throw Object.assign(new Error('EXDEV cross-device link'), { code: 'EXDEV' });
      }),
    };

    const store = createIconCacheStore({ fs: partialFs });
    await store.saveIconCacheState(vfs.app, { version: ICON_CACHE_VERSION, entriesByPath: {} });

    expect(partialFs.writeFile).toHaveBeenCalledTimes(1);
    expect(capturedTemp).toMatch(/\.tmp$/);
    expect(vfs.unlinkSpy).toHaveBeenCalledWith(capturedTemp);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const payload = errorSpy.mock.calls[0][1] as { code?: string };
    expect(payload.code).toBe('EXDEV');
  });
});
