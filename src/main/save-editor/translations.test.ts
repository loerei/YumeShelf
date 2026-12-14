import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('electron', () => ({
  app: undefined,
}));

import { createSaveEditorService } from './index';
import { FileTranslationCache } from './translation-cache';

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: error`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createMockTranslationFs(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>();
  const dirs = new Set<string>();

  for (const [k, v] of Object.entries(initialFiles)) {
    const norm = path.resolve(k);
    files.set(norm, v);
    dirs.add(path.dirname(norm));
  }

  const mkdir = vi.fn(async (p: string) => {
    dirs.add(path.resolve(p));
  });

  const access = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!files.has(norm) && !dirs.has(norm)) throw makeErrno('ENOENT');
  });

  const readFile = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!files.has(norm)) throw makeErrno('ENOENT', `ENOENT: ${norm}`);
    return files.get(norm)!;
  });

  const open = vi.fn(async (p: string, flags: string) => {
    const norm = path.resolve(p);
    let written = '';
    if (flags === 'r+' && !files.has(norm)) throw makeErrno('ENOENT');
    return {
      writeFile: vi.fn(async (data: string) => {
        written = data;
      }),
      sync: vi.fn(async () => {}),
      close: vi.fn(async () => {
        if (flags === 'w') {
          files.set(norm, written);
        }
      }),
    };
  });

  const rename = vi.fn(async (src: string, dest: string) => {
    const ns = path.resolve(src);
    const nd = path.resolve(dest);
    if (!files.has(ns)) throw makeErrno('ENOENT');
    const content = files.get(ns)!;
    files.delete(ns);
    files.set(nd, content);
  });

  const unlink = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!files.has(norm)) throw makeErrno('ENOENT');
    files.delete(norm);
  });

  const stat = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!files.has(norm)) throw makeErrno('ENOENT');
    const content = files.get(norm)!;
    return { isFile: () => true, size: Buffer.byteLength(content, 'utf8'), mtimeMs: 0, mode: 0o644 };
  });

  const chmod = vi.fn(async () => {});
  const readdir = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!dirs.has(norm)) throw makeErrno('ENOENT');
    return [...files.keys()]
      .filter((k) => path.dirname(k) === norm)
      .map((k) => path.basename(k));
  });

  const promises = {
    mkdir,
    access,
    readFile,
    open,
    rename,
    unlink,
    stat,
    chmod,
    readdir,
  } as unknown as typeof fs.promises;

  const fullFs = { promises } as unknown as typeof fs;

  return { files, dirs, promises, fullFs };
}

describe('FileTranslationCache & SaveEditorService Translation Persistence', () => {
  const fixedNow = () => 1700000000000;
  const translationsDir = path.resolve('/mock-translations');

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('FileTranslationCache v2', () => {
    it('creates parent directories recursively, batches multiple setMany into one atomic v2 write on flush, and accepts both node:fs and node:fs/promises', async () => {
      const { files, dirs, promises, fullFs } = createMockTranslationFs();
      const cacheA = new FileTranslationCache({
        translationsDir: '/nested/a',
        fsPromises: promises,
        nowProvider: fixedNow,
      });
      const cacheB = new FileTranslationCache({
        translationsDir: '/nested/b',
        fsPromises: fullFs,
        nowProvider: fixedNow,
      });

      await cacheA.setMany('en', new Map([['HP', 'Health']]));
      await cacheA.setMany('en', new Map([['MP', 'Mana']]));
      expect(promises.open).not.toHaveBeenCalled();

      expect(await cacheA.flush('en')).toEqual({ ok: true });
      expect(promises.open).toHaveBeenCalledTimes(1);

      await cacheB.setMany('ja', new Map([['Gold', 'お金']]));
      expect(await cacheB.flush('ja')).toEqual({ ok: true });

      expect(dirs.has(path.resolve('/nested/a'))).toBe(true);
      expect(dirs.has(path.resolve('/nested/b'))).toBe(true);

      const targetA = path.join('/nested/a', 'save_editor_translations_en.json');
      const parsedA = JSON.parse(files.get(path.resolve(targetA))!);
      expect(parsedA).toEqual({
        schemaVersion: 2,
        entries: {
          HP: { v: 'Health', t: 1700000000000 },
          MP: { v: 'Mana', t: 1700000000000 },
        },
      });
    });

    it('closes handle in inner finally and unlinks temp file in outer catch on sync/rename failure while keeping dirty flag', async () => {
      const { files, promises } = createMockTranslationFs();
      const closeMock = vi.fn().mockResolvedValue(undefined);
      (promises.open as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        writeFile: vi.fn().mockResolvedValue(undefined),
        sync: vi.fn().mockRejectedValue(makeErrno('ENOSPC')),
        close: closeMock,
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });
      await cache.setMany('en', new Map([['a', 'b']]));
      const res = await cache.flush('en');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ENOSPC');

      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(promises.unlink).toHaveBeenCalledTimes(1);
      expect([...files.keys()].some((k) => k.includes('.tmp.'))).toBe(false);

      // Subsequent flush retries because dirtyLangs was not cleared on failure
      const retryRes = await cache.flush('en');
      expect(retryRes).toEqual({ ok: true });
      expect(files.has(path.resolve(path.join(translationsDir, 'save_editor_translations_en.json')))).toBe(true);
    });

    it('returns empty on ENOENT silently, logs sanitized warning on EACCES, and quarantines SyntaxError/invalid root', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const corruptPath = path.join(translationsDir, 'save_editor_translations_corrupt.json');
      const arrayPath = path.join(translationsDir, 'save_editor_translations_arr.json');

      const { files, promises } = createMockTranslationFs({
        [corruptPath]: '{ broken',
        [arrayPath]: '["not", "an", "object"]',
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      expect(await cache.getAll('missing')).toEqual({});
      expect(warnSpy).not.toHaveBeenCalled();

      (promises.readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        makeErrno('EACCES', 'EACCES at C:\\Users\\alice\\locked.json')
      );
      expect(await cache.getAll('locked')).toEqual({});
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');

      expect(await cache.getAll('corrupt')).toEqual({});
      expect(files.has(path.resolve(`${corruptPath}.corrupt.1700000000000`))).toBe(true);

      expect(await cache.getAll('arr')).toEqual({});
      expect(files.has(path.resolve(`${arrayPath}.corrupt.1700000000000`))).toBe(true);
    });

    it('migrates schemaVersion 1 and legacy save_editor_translations.json to schemaVersion 2 without data loss', async () => {
      const legacyEnPath = path.join(translationsDir, 'save_editor_translations.json');
      const v1JaPath = path.join(translationsDir, 'save_editor_translations_ja.json');
      const { files, promises } = createMockTranslationFs({
        [legacyEnPath]: JSON.stringify({ HP: 'Health', Same: 'Same' }),
        [v1JaPath]: JSON.stringify({ schemaVersion: 1, translations: { Gold: 'ゴールド', Same: 'Same' } }),
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      expect(await cache.getAll('en')).toEqual({ HP: 'Health' });
      const migratedEnPath = path.resolve(path.join(translationsDir, 'save_editor_translations_en.json'));
      expect(files.has(path.resolve(legacyEnPath))).toBe(false);
      expect(JSON.parse(files.get(migratedEnPath)!)).toEqual({
        schemaVersion: 2,
        entries: { HP: { v: 'Health', t: 1700000000000 } },
      });

      expect(await cache.getAll('ja')).toEqual({ Gold: 'ゴールド' });
      expect(JSON.parse(files.get(path.resolve(v1JaPath))!)).toEqual({
        schemaVersion: 2,
        entries: { Gold: { v: 'ゴールド', t: 1700000000000 } },
      });
    });

    it('treats schemaVersion > 2 as read-only (FUTURE_SCHEMA_VERSION) without mutating Map or disk', async () => {
      const futurePath = path.join(translationsDir, 'save_editor_translations_de.json');
      const rawFuture = JSON.stringify({ schemaVersion: 3, entries: { A: { v: 'B', t: 1 } } });
      const { files, promises } = createMockTranslationFs({
        [futurePath]: rawFuture,
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      await cache.setMany('de', new Map([['C', 'D']]));
      await cache.deleteMany('de', ['A']);
      expect(await cache.flush('de')).toEqual({ ok: false, error: 'FUTURE_SCHEMA_VERSION' });
      expect(files.get(path.resolve(futurePath))).toBe(rawFuture);
    });

    it('filters __proto__ on getAll seeded from JSON.parse while preserving valid entries', async () => {
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const payload = '{"schemaVersion":2,"entries":{"__proto__":{"v":"evil","t":1},"HP":{"v":"HP","t":1}}}';
      expect(Object.hasOwn(JSON.parse(payload).entries, '__proto__')).toBe(true);

      const { promises } = createMockTranslationFs({
        [enPath]: payload,
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      const result = await cache.getAll('en');
      expect(Object.hasOwn(result, '__proto__')).toBe(false);
      expect(result.HP).toBe('HP');
    });

    it('enforces maxEntriesPerLang LRU eviction in O(1) using ascending t load order and getMany/setMany recency', async () => {
      let tick = 100;
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const { promises } = createMockTranslationFs({
        [enPath]: JSON.stringify({
          schemaVersion: 2,
          entries: {
            k2: { v: 'v2', t: 20 },
            k1: { v: 'v1', t: 10 },
            k3: { v: 'v3', t: 30 },
          },
        }),
      });

      const cache = new FileTranslationCache({
        translationsDir,
        maxEntriesPerLang: 3,
        fsPromises: promises,
        nowProvider: () => ++tick,
      });

      // Touch k1 via getMany so k2 becomes the oldest
      const hit = await cache.getMany('en', ['k1']);
      expect(hit.get('k1')).toBe('v1');

      // Insert k4 -> should evict k2 (oldest), keeping k1, k3, k4
      await cache.setMany('en', new Map([['k4', 'v4']]));
      const all = await cache.getAll('en');
      expect(all).toEqual({ k1: 'v1', k3: 'v3', k4: 'v4' });
    });

    it('supports cold-start getStats() and clearCache() discovery while ignoring .corrupt.* / .tmp.* and DANGEROUS_KEYS', async () => {
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const jaPath = path.join(translationsDir, 'save_editor_translations_ja.json');
      const corruptArtifact = path.join(translationsDir, 'save_editor_translations_en.json.corrupt.123');
      const tmpArtifact = path.join(translationsDir, 'save_editor_translations_en.json.tmp.123');
      const protoFile = path.join(translationsDir, 'save_editor_translations___proto__.json');

      const { files, promises } = createMockTranslationFs({
        [enPath]: JSON.stringify({ schemaVersion: 2, entries: { HP: { v: 'Health', t: 1 } } }),
        [jaPath]: JSON.stringify({ schemaVersion: 2, entries: { MP: { v: '魔力', t: 2 }, GP: { v: '金', t: 3 } } }),
        [corruptArtifact]: 'bad',
        [tmpArtifact]: 'tmp',
        [protoFile]: JSON.stringify({ schemaVersion: 2, entries: { X: { v: 'Y', t: 1 } } }),
      });

      const freshCache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      const stats = await freshCache.getStats();
      expect(stats.totalEntries).toBe(3);
      expect(stats.totalBytes).toBeGreaterThan(0);
      expect(Object.keys(stats.languages).sort()).toEqual(['en', 'ja']);
      expect(Object.hasOwn(stats.languages, '__proto__')).toBe(false);

      await freshCache.clearCache();
      expect(files.has(path.resolve(enPath))).toBe(false);
      expect(files.has(path.resolve(jaPath))).toBe(false);
      expect(files.has(path.resolve(corruptArtifact))).toBe(true);
      expect(files.has(path.resolve(tmpArtifact))).toBe(true);

      const afterStats = await freshCache.getStats();
      expect(afterStats).toEqual({ totalEntries: 0, totalBytes: 0, languages: {} });
    });

    it('self-heals poisoned non-target-script identity entries on v2 load and skips them in setMany', async () => {
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const zhPath = path.join(translationsDir, 'save_editor_translations_zh.json');
      const { files, promises } = createMockTranslationFs({
        [enPath]: JSON.stringify({
          schemaVersion: 2,
          entries: {
            HP: { v: 'HP', t: 1 },
            '鸡腿肉': { v: '鸡腿肉', t: 2 },
            'ローカル1': { v: 'ローカル1', t: 3 },
            '小块兽肉': { v: 'small pieces of animal meat', t: 4 },
          },
        }),
        [zhPath]: JSON.stringify({
          schemaVersion: 2,
          entries: {
            '鸡腿肉': { v: '鸡腿肉', t: 1 },
          },
        }),
      });

      const cache = new FileTranslationCache({
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      const enLoaded = await cache.getAll('en');
      expect(enLoaded).toEqual({
        HP: 'HP',
        '小块兽肉': 'small pieces of animal meat',
      });

      // Disk file should be persisted without the poisoned entries
      const persistedEn = JSON.parse(files.get(path.resolve(enPath))!);
      expect(Object.keys(persistedEn.entries).sort()).toEqual(['HP', '小块兽肉']);

      // Target-script identity for zh is preserved
      expect(await cache.getAll('zh')).toEqual({ '鸡腿肉': '鸡腿肉' });

      // setMany must also ignore poisoned non-target-script identity entries
      await cache.setMany(
        'en',
        new Map([
          ['大块兽肉', '大块兽肉'],
          ['Gold', 'Gold'],
          ['鸡腿肉', 'Chicken thigh'],
        ])
      );
      expect(await cache.getAll('en')).toEqual({
        HP: 'HP',
        '小块兽肉': 'small pieces of animal meat',
        Gold: 'Gold',
        '鸡腿肉': 'Chicken thigh',
      });
    });
  });

  describe('createSaveEditorService translation lifecycle', () => {
    it('falls back to os.tmpdir() when app is unavailable and translationsDir is omitted, and handles startup sweep EACCES', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { promises } = createMockTranslationFs();
      (promises.readdir as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        makeErrno('EACCES', 'EACCES: C:\\Users\\alice\\tmp')
      );

      const service = createSaveEditorService({
        libraryState: { getGameRecord: vi.fn() },
        saveFolderResolver: { resolveSaveFolder: vi.fn() },
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled());
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
      expect(await service.loadTranslations('en')).toEqual({});
    });

    it('migrates legacy unversioned dictionary via non-reentrant write-back without deadlock and degrades gracefully on read-only FS', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const { files, promises } = createMockTranslationFs({
        [enPath]: JSON.stringify({ Gold: 'Coins' }),
      });

      const service = createSaveEditorService({
        libraryState: { getGameRecord: vi.fn() },
        saveFolderResolver: { resolveSaveFolder: vi.fn() },
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      const loaded = await service.loadTranslations('en');
      expect(loaded).toEqual({ Gold: 'Coins' });

      const persisted = JSON.parse(files.get(path.resolve(enPath))!);
      expect(persisted).toEqual({
        schemaVersion: 2,
        entries: { Gold: { v: 'Coins', t: 1700000000000 } },
      });

      // Non-fatal degradation when write-back fails (e.g., read-only filesystem)
      const roPath = path.join(translationsDir, 'save_editor_translations_fr.json');
      files.set(path.resolve(roPath), JSON.stringify({ Vie: 'Life' }));
      (promises.open as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        makeErrno('EROFS', 'EROFS at C:\\Users\\alice\\ro')
      );

      const roLoaded = await service.loadTranslations('fr');
      expect(roLoaded).toEqual({ Vie: 'Life' });
      expect(warnSpy).toHaveBeenCalled();
    });

    it('aborts saveTranslations with FUTURE_SCHEMA_VERSION on schemaVersion > 2, strips k===v, and serializes concurrent writes', async () => {
      const futurePath = path.join(translationsDir, 'save_editor_translations_de.json');
      const enPath = path.join(translationsDir, 'save_editor_translations_en.json');
      const { files, promises } = createMockTranslationFs({
        [futurePath]: JSON.stringify({ schemaVersion: 3, entries: { A: { v: 'B', t: 1 } } }),
      });

      const service = createSaveEditorService({
        libraryState: { getGameRecord: vi.fn() },
        saveFolderResolver: { resolveSaveFolder: vi.fn() },
        translationsDir,
        fsPromises: promises,
        nowProvider: fixedNow,
      });

      const futureRes = await service.saveTranslations('de', { C: 'D' });
      expect(futureRes).toEqual({ ok: false, error: 'FUTURE_SCHEMA_VERSION' });

      // Concurrent writes serialize, merge cleanly, and delete k===v entries
      await Promise.all([
        service.saveTranslations('en', { Key1: 'Val1', Same: 'Same' }),
        service.saveTranslations('en', { Key2: 'Val2' }),
      ]);
      await service.saveTranslations('en', { Key1: 'Key1' });

      const finalEn = JSON.parse(files.get(path.resolve(enPath))!);
      expect(finalEn).toEqual({
        schemaVersion: 2,
        entries: {
          Key2: { v: 'Val2', t: 1700000000000 },
        },
      });
    });
  });
});
