import { EventEmitter, getEventListeners } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { YumeEngine } from '@yumeshelf/engine';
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
import {
  convertIcoBufferToPng,
  createIconPipeline,
  type ConvertIcoFileHandle,
  type ConvertIcoFs,
  type IconPipelineAppInterface,
  type IconPipelineIpcMainInterface,
  type IconPipelineProtocolInterface,
} from './service';
import type { NativeImageFactoryLike } from './cropper';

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

class FakeWorkerProcess extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  readonly send = vi.fn((_msg: unknown) => true);
  readonly kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.exitCode = 0;
    this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    this.emit('exit', this.exitCode, this.signalCode);
    return true;
  });

  constructor(pid = 4200) {
    super();
    this.pid = pid;
  }
}

function createMockPipelineHarness(options: {
  userDataDir?: string;
  getFileIcon?: IconPipelineAppInterface['getFileIcon'];
  getAppPath?: () => string;
  getPath?: (name: string) => string;
} = {}) {
  const vfs = createVirtualFs(options.userDataDir ?? '/virtual/pipeline');
  let protocolHandler: ((req: Request) => Promise<Response> | Response) | null = null;
  let ipcHandler: ((event: unknown, ...args: unknown[]) => unknown) | null = null;

  const getFileIconSpy = vi.fn(
    options.getFileIcon ?? (async () => null)
  );

  const app: IconPipelineAppInterface = {
    getPath: options.getPath ?? vfs.app.getPath,
    getAppPath: options.getAppPath ?? (() => '/virtual/app'),
    getFileIcon: getFileIconSpy,
  };

  const protocol: IconPipelineProtocolInterface = {
    handle: (_scheme, handler) => {
      protocolHandler = handler;
    },
  };

  const ipcMain: IconPipelineIpcMainInterface = {
    handle: (_channel, listener) => {
      ipcHandler = listener;
    },
  };

  return {
    vfs,
    app,
    protocol,
    ipcMain,
    getFileIconSpy,
    getProtocolHandler: () => {
      if (!protocolHandler) throw new Error('protocol handler not registered');
      return protocolHandler;
    },
    getIpcHandler: () => {
      if (!ipcHandler) throw new Error('ipc handler not registered');
      return ipcHandler;
    },
  };
}

describe('IconPipeline integration & service.ts hardening', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('(a)-pipeline: IconPipeline.dispose() awaits active Write #1 and coalesced Write #2 so both entries persist', async () => {
    const harness = createMockPipelineHarness({ userDataDir: '/virtual/coalesce-pipeline' });
    const exe1 = normalizeExecutablePath('/games/coalesce/game1.exe');
    const exe2 = normalizeExecutablePath('/games/coalesce/game2.exe');
    harness.vfs.statsByPath.set(exe1, { size: 111, mtimeMs: 1111 });
    harness.vfs.statsByPath.set(exe2, { size: 222, mtimeMs: 2222 });

    const write1Started = createDeferred<void>();
    const releaseWrite1 = createDeferred<void>();
    const write2Started = createDeferred<void>();
    const releaseWrite2 = createDeferred<void>();
    let renameCalls = 0;

    const resilientRename = vi.fn(async (src: string, dest: string) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        write1Started.resolve();
        await releaseWrite1.promise;
      } else if (renameCalls === 2) {
        write2Started.resolve();
        await releaseWrite2.promise;
      }
      await harness.vfs.fs.rename(src, dest);
    });

    const extractSpy = vi.spyOn(YumeEngine, 'extractIcon');
    extractSpy
      .mockResolvedValueOnce({
        source: 'pe-rsrc',
        isPng: true,
        buffer: Buffer.from('png-1'),
        mimeType: 'image/png',
        width: 64,
        height: 64,
      })
      .mockResolvedValueOnce({
        source: 'pe-rsrc',
        isPng: true,
        buffer: Buffer.from('png-2'),
        mimeType: 'image/png',
        width: 64,
        height: 64,
      });

    const pipeline = createIconPipeline({
      app: harness.app,
      protocol: harness.protocol,
      ipcMain: harness.ipcMain,
      sourceRootDir: '/virtual/src',
      targetPlatform: 'linux',
      nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
      cacheStoreOptions: { fs: harness.vfs.fs, resilientRename },
    });
    pipeline.registerProtocolHandler();
    const handler = harness.getProtocolHandler();

    const r1 = await handler(new Request(`game-icon://app?path=${encodeURIComponent(exe1)}`));
    expect(r1.status).toBe(200);
    const flush1 = pipeline.flushCache();
    await write1Started.promise;

    const r2 = await handler(new Request(`game-icon://app?path=${encodeURIComponent(exe2)}`));
    expect(r2.status).toBe(200);

    let disposeSettled = false;
    const disposePromise = pipeline.dispose().then(() => {
      disposeSettled = true;
    });
    await flushMicrotasks();
    expect(disposeSettled).toBe(false);

    releaseWrite1.resolve();
    await write2Started.promise;
    await flushMicrotasks();
    expect(disposeSettled).toBe(false);

    releaseWrite2.resolve();
    await Promise.all([flush1, disposePromise]);
    expect(disposeSettled).toBe(true);

    const persisted = JSON.parse(
      harness.vfs.files.get(path.resolve(harness.vfs.indexFile)) as string
    ) as IconCacheState;
    expect(Object.keys(persisted.entriesByPath)).toEqual([exe1, exe2]);
  });

  it('(h) sanitizes all 8 diagnostic error log sites in service.ts with <USER_DIR> and zero raw username', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // (i) L153: convertIcoBufferToPng
    const icoRes = await convertIcoBufferToPng(Buffer.from('ico'), {
      createFromBuffer: () => {
        throw new Error('ICO decode failed at C:\\Users\\alice\\tmp.ico');
      },
    });
    expect(icoRes).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][ICON] Failed to convert ICO buffer to PNG:');
    expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('<USER_DIR>');
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');

    // (ii) L447 & L464: protocol handler & IPC handler top-level catches
    errorSpy.mockClear();
    {
      const harness = createMockPipelineHarness({
        getPath: () => {
          throw new Error('Cannot access C:\\Users\\alice\\AppData');
        },
      });
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      pipeline.registerIpcHandler();

      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Users\\alice\\Games\\demo.exe')}`)
      );
      expect(resp.status).toBe(500);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe('[MAIN][PROTOCOL] game-icon error:');
      expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');

      errorSpy.mockClear();
      const ipcResult = await harness.getIpcHandler()(null, 'C:\\Users\\alice\\Games\\demo.exe');
      expect(ipcResult).toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe('[MAIN][IPC] get-icon top-level error:');
      expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }

    // (iii) L204: Stage 2/3 engine extraction catch
    warnSpy.mockClear();
    {
      const harness = createMockPipelineHarness();
      vi.spyOn(YumeEngine, 'extractIcon').mockRejectedValueOnce(
        new Error('Engine failed at C:\\Users\\alice\\Games\\demo.exe')
      );
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Users\\alice\\Games\\demo.exe')}`)
      );
      expect(resp.status).toBe(404);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][ICON] Engine extraction error:');
      expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }

    // (iv) L336: Stage 4 worker-pool catch
    errorSpy.mockClear();
    {
      const harness = createMockPipelineHarness({
        getAppPath: () => {
          throw new Error('App path error at C:\\Users\\alice\\App');
        },
      });
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce(null);
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'win32',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Users\\alice\\Games\\demo.exe')}`)
      );
      expect(resp.status).toBe(404);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe('[MAIN][IPC] extract-file-icon node-worker error:');
      expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }

    // (v) persistIconToCache: cache PNG write failure
    warnSpy.mockClear();
    {
      const harness = createMockPipelineHarness();
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce({
        source: 'pe-rsrc',
        isPng: true,
        buffer: Buffer.from('mock-png'),
        mimeType: 'image/png',
        width: 64,
        height: 64,
      });
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
        cacheStoreOptions: {
          fs: {
            ...harness.vfs.fs,
            stat: vi.fn().mockResolvedValue({ size: 128, mtimeMs: 1000 }),
            mkdir: vi.fn().mockResolvedValue(undefined),
            readFile: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
            writeFile: vi
              .fn()
              .mockRejectedValue(
                Object.assign(new Error('ENOSPC writing C:\\Users\\alice\\AppData\\cache.png'), {
                  code: 'ENOSPC',
                })
              ),
          },
        },
      });
      pipeline.registerProtocolHandler();
      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Users\\alice\\Games\\demo.exe')}`)
      );
      expect(resp.status).toBe(200);
      await pipeline.flushCache();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][CACHE] Failed to persist high-res icon to cache:');
      expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }

    // (vi) L362: Stage-5 app.getFileIcon failure
    warnSpy.mockClear();
    {
      const harness = createMockPipelineHarness({
        getFileIcon: async () => {
          throw new Error('Shell icon lookup failed for C:\\Users\\alice\\Games\\demo.exe');
        },
      });
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce(null);
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Users\\alice\\Games\\demo.exe')}`)
      );
      expect(resp.status).toBe(404);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][ICON] app.getFileIcon fallback failed:');
      expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }

    // (vii) L303: macOS .app bundle .icns conversion failure
    warnSpy.mockClear();
    {
      const harness = createMockPipelineHarness();
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce({
        source: 'app-bundle',
        isPng: false,
        buffer: Buffer.from('icns-bad'),
        mimeType: 'image/icns',
      });
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'darwin',
        nativeImage: {
          createFromBuffer: () => {
            throw new Error('ICNS decode failed at /Users/alice/Applications/Game.app');
          },
        },
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('/Users/alice/Applications/Game.app')}`)
      );
      expect(resp.status).toBe(404);
      expect(harness.getFileIconSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe(
        '[MAIN][ICON] Failed to convert app-bundle icon buffer to PNG:'
      );
      expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
      await pipeline.dispose();
    }
  });

  it('(i).3 performs single-pass crop using injected nativeImage and persists cropped bytes once', async () => {
    const harness = createMockPipelineHarness({ userDataDir: '/virtual/single-crop' });
    const exePath = normalizeExecutablePath('/games/single-crop/game.bin');
    harness.vfs.statsByPath.set(exePath, { size: 400, mtimeMs: 5000 });

    const uncroppedPngBytes = Buffer.from('uncropped-png-bytes');
    const croppedPngBytes = Buffer.from('cropped-png-bytes');

    const bitmap = Buffer.alloc(100 * 100 * 4, 0);
    for (let y = 40; y <= 59; y += 1) {
      for (let x = 40; x <= 59; x += 1) {
        bitmap[(y * 100 + x) * 4 + 3] = 255;
      }
    }

    const cropSpy = vi.fn(() => ({
      toPNG: () => croppedPngBytes,
    }));
    const createFromBufferSpy = vi.fn(() => ({
      isEmpty: () => false,
      getSize: () => ({ width: 100, height: 100 }),
      toBitmap: () => bitmap,
      crop: cropSpy,
    }));
    const injectedNativeImage: NativeImageFactoryLike = {
      createFromBuffer: createFromBufferSpy,
    };

    vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce({
      source: 'pe-rsrc',
      isPng: true,
      buffer: uncroppedPngBytes,
      mimeType: 'image/png',
      width: 100,
      height: 100,
    });

    const pipeline = createIconPipeline({
      app: harness.app,
      protocol: harness.protocol,
      ipcMain: harness.ipcMain,
      sourceRootDir: '/virtual/src',
      targetPlatform: 'linux',
      nativeImage: injectedNativeImage,
      cacheStoreOptions: { fs: harness.vfs.fs },
    });
    pipeline.registerProtocolHandler();

    const resp = await harness.getProtocolHandler()(
      new Request(`game-icon://app?path=${encodeURIComponent(exePath)}`)
    );
    expect(resp.status).toBe(200);
    await pipeline.flushCache();

    expect(createFromBufferSpy).toHaveBeenCalledTimes(1);
    expect(cropSpy).toHaveBeenCalledTimes(1);
    expect(cropSpy).toHaveBeenCalledWith({ x: 38, y: 38, width: 24, height: 24 });

    const pngWriteCall = harness.vfs.writeFileSpy.mock.calls.find(([target]) =>
      String(target).endsWith('.png')
    );
    expect(pngWriteCall).toBeDefined();
    const persistedPngBuffer = Buffer.isBuffer(pngWriteCall?.[1])
      ? pngWriteCall[1]
      : Buffer.from(String(pngWriteCall?.[1] ?? ''));
    expect(persistedPngBuffer.equals(croppedPngBytes)).toBe(true);
    await pipeline.dispose();
  });

  it('(k) convertIcoBufferToPng fsOverride handles EEXIST, ENOSPC+close failure ordering, and primary handle.close() rejection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // (a) open rejects with EEXIST -> no createFromPath, no unlink
    {
      const createFromPathSpy = vi.fn();
      const customNativeImage: NativeImageFactoryLike = {
        createFromBuffer: () => ({ isEmpty: () => true }),
        createFromPath: createFromPathSpy,
      };
      const open = vi.fn(async () => {
        throw Object.assign(new Error('EEXIST creating C:\\Users\\alice\\tmp.ico'), { code: 'EEXIST' });
      });
      const unlink = vi.fn(async () => undefined);
      const fsOverride: ConvertIcoFs = { open, unlink };

      const result = await convertIcoBufferToPng(Buffer.from('ico'), customNativeImage, fsOverride);
      expect(result).toBeNull();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(expect.stringMatching(/yume-icon-.*\.ico$/), 'wx', 0o600);
      expect(createFromPathSpy).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[MAIN][ICON] Failed to convert ICO buffer to PNG:');
      const serialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized).toContain('EEXIST');
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
    }

    // (b) writeFile rejects with ENOSPC & handle.close rejects -> close before unlink, primary ENOSPC preserved
    warnSpy.mockClear();
    {
      const createFromPathSpy = vi.fn();
      const customNativeImage: NativeImageFactoryLike = {
        createFromBuffer: () => ({ isEmpty: () => true }),
        createFromPath: createFromPathSpy,
      };
      const handleClose = vi.fn(async () => {
        throw Object.assign(new Error('EBADF close'), { code: 'EBADF' });
      });
      const handle: ConvertIcoFileHandle = {
        writeFile: vi.fn(async () => {
          throw Object.assign(new Error('ENOSPC writing C:\\Users\\alice\\tmp.ico'), { code: 'ENOSPC' });
        }),
        close: handleClose,
      };
      const open = vi.fn(async (_targetPath: string, _flags: string, _mode?: number) => handle);
      const unlink = vi.fn(async () => undefined);
      const fsOverride: ConvertIcoFs = { open, unlink };

      const result = await convertIcoBufferToPng(Buffer.from('ico'), customNativeImage, fsOverride);
      const openedPath = open.mock.calls[0][0];
      expect(open).toHaveBeenCalledWith(expect.stringMatching(/yume-icon-.*\.ico$/), 'wx', 0o600);
      expect(result).toBeNull();
      expect(createFromPathSpy).not.toHaveBeenCalled();
      expect(handleClose).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledWith(openedPath);
      expect(handleClose.mock.invocationCallOrder[0]).toBeLessThan(unlink.mock.invocationCallOrder[0]);
      const serialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized).toContain('ENOSPC');
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
    }

    // (c) writeFile resolves & primary handle.close() rejects -> single close, unlink called, no createFromPath
    warnSpy.mockClear();
    {
      const createFromPathSpy = vi.fn();
      const customNativeImage: NativeImageFactoryLike = {
        createFromBuffer: () => ({ isEmpty: () => true }),
        createFromPath: createFromPathSpy,
      };
      const handleClose = vi.fn(async () => {
        throw Object.assign(new Error('EIO closing C:\\Users\\alice\\tmp.ico'), { code: 'EIO' });
      });
      const handle: ConvertIcoFileHandle = {
        writeFile: vi.fn(async () => undefined),
        close: handleClose,
      };
      const open = vi.fn(async (_targetPath: string, _flags: string, _mode?: number) => handle);
      const unlink = vi.fn(async () => undefined);
      const fsOverride: ConvertIcoFs = { open, unlink };

      const result = await convertIcoBufferToPng(Buffer.from('ico'), customNativeImage, fsOverride);
      const openedPath = open.mock.calls[0][0];
      expect(result).toBeNull();
      expect(handleClose).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledWith(openedPath);
      expect(createFromPathSpy).not.toHaveBeenCalled();
      const serialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
    }
  });

  it('(l)(i) aborts post-await in-flight extraction with HTTP 499, zero crop/cache writes, and zero timers', async () => {
    vi.useFakeTimers();
    const getFileIconStarted = createDeferred<void>();
    const releaseGetFileIcon = createDeferred<{ isEmpty: () => boolean; toPNG: () => Buffer }>();
    const createFromBufferSpy = vi.fn(() => ({ isEmpty: () => true }));

    const harness = createMockPipelineHarness({
      getFileIcon: async () => {
        getFileIconStarted.resolve();
        return releaseGetFileIcon.promise;
      },
    });
    vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce(null);

    const pipeline = createIconPipeline({
      app: harness.app,
      protocol: harness.protocol,
      ipcMain: harness.ipcMain,
      sourceRootDir: '/virtual/src',
      targetPlatform: 'linux',
      nativeImage: { createFromBuffer: createFromBufferSpy },
      cacheStoreOptions: { fs: harness.vfs.fs },
    });
    pipeline.registerProtocolHandler();

    try {
      const controller = new AbortController();
      const reqPromise = harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('/games/abort/game.bin')}`, {
          signal: controller.signal,
        })
      );

      await getFileIconStarted.promise;
      controller.abort();
      releaseGetFileIcon.resolve({ isEmpty: () => false, toPNG: () => Buffer.from('late-png') });

      const resp = await reqPromise;
      expect(resp.status).toBe(499);
      expect(createFromBufferSpy).not.toHaveBeenCalled();
      expect(harness.vfs.writeFileSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await pipeline.dispose();
    }
  });

  it('(l)(ii) evicts queued Stage-4 request on AbortSignal with HTTP 499, zero Stage-5 fallthrough, and delivers HTTP 200 to live Request #3', async () => {
    vi.useFakeTimers();
    const harness = createMockPipelineHarness({ userDataDir: '/virtual/stage4-abort' });
    const req1Path = 'C:\\Games\\req1.exe';
    const req2Path = 'C:\\Games\\req2.exe';
    const req3Path = 'C:\\Games\\req3.exe';

    const req1Sent = createDeferred<{ id: number; path: string }>();
    const req3Sent = createDeferred<{ id: number; path: string }>();
    const req2EnteredStage2 = createDeferred<void>();

    const sentPaths: string[] = [];
    const fakeWorker = new FakeWorkerProcess(5001);
    fakeWorker.send.mockImplementation((rawMsg: unknown) => {
      const msg = rawMsg as { id: number; path: string };
      sentPaths.push(msg.path);
      if (msg.path === req1Path) {
        req1Sent.resolve(msg);
      } else if (msg.path === req3Path) {
        req3Sent.resolve(msg);
      }
      return true;
    });

    const forkImpl = vi.fn(() => {
      queueMicrotask(() => {
        fakeWorker.emit('message', { type: 'ready' });
      });
      return fakeWorker as unknown as ChildProcess;
    });

    vi.spyOn(YumeEngine, 'extractIcon').mockImplementation(async (targetPath: string) => {
      if (targetPath === req2Path) {
        req2EnteredStage2.resolve();
      }
      return null;
    });

    const pipeline = createIconPipeline({
      app: harness.app,
      protocol: harness.protocol,
      ipcMain: harness.ipcMain,
      sourceRootDir: '/virtual/src',
      targetPlatform: 'win32',
      nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
      cacheStoreOptions: { fs: harness.vfs.fs },
      workerPoolOptions: { forkImpl },
    });
    pipeline.registerProtocolHandler();
    const handler = harness.getProtocolHandler();

    try {
      const res1Promise = handler(new Request(`game-icon://app?path=${encodeURIComponent(req1Path)}`));
      const req1Msg = await req1Sent.promise;

      const controller2 = new AbortController();
      const req2 = new Request(`game-icon://app?path=${encodeURIComponent(req2Path)}`, {
        signal: controller2.signal,
      });
      const req3 = new Request(`game-icon://app?path=${encodeURIComponent(req3Path)}`);

      const res2Promise = handler(req2);
      const res3Promise = handler(req3);

      await req2EnteredStage2.promise;
      await flushMicrotasks();
      expect(getEventListeners(req2.signal, 'abort')).toHaveLength(1);

      controller2.abort();
      expect(getEventListeners(req2.signal, 'abort')).toHaveLength(0);

      const res2 = await res2Promise;
      expect(res2.status).toBe(499);
      expect(harness.getFileIconSpy).not.toHaveBeenCalled();

      // Complete Request #1
      fakeWorker.emit('message', {
        id: req1Msg.id,
        base64: Buffer.from('png-req-1').toString('base64'),
        meta: { pid: 5001 },
      });
      const res1 = await res1Promise;
      expect(res1.status).toBe(200);

      // Complete Request #3
      const req3Msg = await req3Sent.promise;
      const expectedPng3 = Buffer.from('png-req-3-bytes');
      fakeWorker.emit('message', {
        id: req3Msg.id,
        base64: expectedPng3.toString('base64'),
        meta: { pid: 5001 },
      });
      const res3 = await res3Promise;
      expect(res3.status).toBe(200);
      expect(Buffer.from(await res3.arrayBuffer()).equals(expectedPng3)).toBe(true);
      expect(sentPaths).not.toContain(req2Path);
    } finally {
      await pipeline.dispose();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(m) returns HTTP 200 with exact bytes for both ArrayBuffer-backed and SharedArrayBuffer-backed Buffers', async () => {
    const harness = createMockPipelineHarness();
    const abBytes = Buffer.from([1, 2, 3, 4, 5, 6]);
    const sab = new SharedArrayBuffer(6);
    const sabView = new Uint8Array(sab);
    sabView.set([10, 20, 30, 40, 50, 60]);
    const sabBuffer = Buffer.from(sab);

    vi.spyOn(YumeEngine, 'extractIcon')
      .mockResolvedValueOnce({
        source: 'local-image',
        isPng: true,
        buffer: abBytes,
        mimeType: 'image/png',
      })
      .mockResolvedValueOnce({
        source: 'local-image',
        isPng: true,
        buffer: sabBuffer,
        mimeType: 'image/png',
      });

    const pipeline = createIconPipeline({
      app: harness.app,
      protocol: harness.protocol,
      ipcMain: harness.ipcMain,
      sourceRootDir: '/virtual/src',
      targetPlatform: 'linux',
      cacheStoreOptions: { fs: harness.vfs.fs },
    });
    pipeline.registerProtocolHandler();
    const handler = harness.getProtocolHandler();

    const respAb = await handler(new Request(`game-icon://app?path=${encodeURIComponent('/games/ab/game.bin')}`));
    expect(respAb.status).toBe(200);
    expect(Buffer.from(await respAb.arrayBuffer()).equals(abBytes)).toBe(true);

    const respSab = await handler(new Request(`game-icon://app?path=${encodeURIComponent('/games/sab/game.bin')}`));
    expect(respSab.status).toBe(200);
    expect(Buffer.from(await respSab.arrayBuffer()).equals(Buffer.from([10, 20, 30, 40, 50, 60]))).toBe(true);

    await pipeline.dispose();
  });

  it('dispose() short-circuits post-dispose entry, in-flight Stage-5 app.getFileIcon, and mid-Stage-4 worker extraction without Stage-5 fallthrough', async () => {
    vi.useFakeTimers();

    // (a) Post-dispose entry short-circuit
    {
      const harness = createMockPipelineHarness();
      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();
      await pipeline.dispose();

      const resp = await harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('/games/post-dispose/game.bin')}`)
      );
      expect(resp.status).toBe(404);
      expect(harness.getFileIconSpy).not.toHaveBeenCalled();
      expect(harness.vfs.writeFileSpy).not.toHaveBeenCalled();
    }

    // (b) In-flight deferred Stage-5 app.getFileIcon resolves after dispose()
    {
      const getFileIconStarted = createDeferred<void>();
      const releaseGetFileIcon = createDeferred<{ isEmpty: () => boolean; toPNG: () => Buffer }>();
      const harness = createMockPipelineHarness({
        getFileIcon: async () => {
          getFileIconStarted.resolve();
          return releaseGetFileIcon.promise;
        },
      });
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce(null);

      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'linux',
        cacheStoreOptions: { fs: harness.vfs.fs },
      });
      pipeline.registerProtocolHandler();

      const reqPromise = harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('/games/in-flight-stage5/game.bin')}`)
      );
      await getFileIconStarted.promise;
      await pipeline.dispose();

      releaseGetFileIcon.resolve({ isEmpty: () => false, toPNG: () => Buffer.from('late-fallback') });
      const resp = await reqPromise;
      expect(resp.status).toBe(404);
      expect(harness.vfs.writeFileSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }

    // (c) Mid-Stage-4 dispose() anti-fallthrough to Stage 5 app.getFileIcon
    {
      const harness = createMockPipelineHarness();
      const stage4InFlight = createDeferred<void>();
      const fakeWorker = new FakeWorkerProcess(6001);
      fakeWorker.send.mockImplementation(() => {
        stage4InFlight.resolve();
        return true;
      });
      const forkImpl = vi.fn(() => {
        queueMicrotask(() => {
          fakeWorker.emit('message', { type: 'ready' });
        });
        return fakeWorker as unknown as ChildProcess;
      });
      vi.spyOn(YumeEngine, 'extractIcon').mockResolvedValueOnce(null);

      const pipeline = createIconPipeline({
        app: harness.app,
        protocol: harness.protocol,
        ipcMain: harness.ipcMain,
        sourceRootDir: '/virtual/src',
        targetPlatform: 'win32',
        cacheStoreOptions: { fs: harness.vfs.fs },
        workerPoolOptions: { forkImpl },
      });
      pipeline.registerProtocolHandler();

      const reqPromise = harness.getProtocolHandler()(
        new Request(`game-icon://app?path=${encodeURIComponent('C:\\Games\\mid-stage4\\game.exe')}`)
      );
      await stage4InFlight.promise;
      await pipeline.dispose();

      const resp = await reqPromise;
      expect(resp.status).toBe(404);
      expect(harness.getFileIconSpy).not.toHaveBeenCalled();
      expect(harness.vfs.writeFileSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
