import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import type * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
  RubyHash,
  RubyInteger,
  RubyObject,
  SaveCodecError,
  UNITY_AES_JSON_WIRE_META,
  YumeEngine,
  dumpAllRubyMarshal,
  loadRubyMarshal,
  type EngineLogger,
  type JsonSchemaDialect,
  type SaveCodecOptions,
  type UnityAesKeyDescriptor,
} from '@yumeshelf/engine';
import { SaveDataEngine, type SaveDataEngineConfig, type SaveFormatStrategy } from './engine';
import { adaptFileSystem } from '../library-state/scanner';
import bakinSgsFormat from './formats/bakin-sgs';
import flashSolFormat from './formats/flash-sol';
import pureJsonFormat from './formats/pure-json';
import renpyFormat from './formats/renpy';
import rpgMakerRgssFormat from './formats/rpg-maker-rgss';
import tincDoubleAesJsonFormat from './formats/tinc-double-aes-json';
import unityAesJsonFormat from './formats/unity-aes-json';
import unityMonoBinFormat from './formats/unity-mono-bin';
import {
  createSaveEditorService,
  resolveCandidateDataDir,
  resolveEffectiveSaveEngine,
  sanitizeLoggerContext,
} from './index';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock-userData'),
  },
}));

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: error`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

interface VirtualEntry {
  type: 'file' | 'dir' | 'symlink' | 'dangling-symlink';
  content?: Buffer;
  mode?: number;
  target?: string;
  mtimeMs?: number;
}

function createVirtualFs(initialFiles: Record<string, Buffer | string | VirtualEntry> = {}) {
  const entries = new Map<string, VirtualEntry>();
  entries.set(path.resolve('/game/save'), { type: 'dir' });
  entries.set(path.resolve('/game/data'), { type: 'dir' });
  entries.set(path.resolve('/mock-userData/save-mappings'), { type: 'dir' });

  for (const [rawPath, val] of Object.entries(initialFiles)) {
    const norm = path.resolve(rawPath);
    entries.set(path.dirname(norm), { type: 'dir' });
    if (Buffer.isBuffer(val)) {
      entries.set(norm, { type: 'file', content: val, mode: 0o644 });
    } else if (typeof val === 'string') {
      entries.set(norm, { type: 'file', content: Buffer.from(val, 'utf8'), mode: 0o644 });
    } else {
      entries.set(norm, val);
    }
  }

  const mkdir = vi.fn(async (p: string) => {
    entries.set(path.resolve(p), { type: 'dir' });
  });

  const access = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!entries.has(norm)) throw makeErrno('ENOENT', `ENOENT: ${norm}`);
  });

  const stat = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    const entry = entries.get(norm);
    if (!entry || entry.type === 'dangling-symlink') {
      throw makeErrno('ENOENT', `ENOENT: ${norm}`);
    }
    const target = entry.type === 'symlink' && entry.target ? entries.get(path.resolve(entry.target)) : entry;
    if (!target) throw makeErrno('ENOENT');
    return {
      isFile: () => target.type === 'file',
      isDirectory: () => target.type === 'dir',
      size: target.content ? target.content.length : 0,
      mode: target.mode ?? 0o644,
      mtimeMs: target.mtimeMs ?? 1_700_000_000_000,
    };
  });

  const readFile = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    const entry = entries.get(norm);
    if (!entry || entry.type !== 'file') throw makeErrno('ENOENT', `ENOENT: ${norm}`);
    return entry.content!;
  });

  const copyFile = vi.fn(async (src: string, dest: string) => {
    const resolvedDest = path.resolve(dest);
    const parentDir = path.dirname(resolvedDest);
    const parentEntry = entries.get(parentDir);
    if (!parentEntry || parentEntry.type !== 'dir') {
      throw makeErrno('ENOENT', `ENOENT: ${parentDir}`);
    }
    const s = entries.get(path.resolve(src));
    if (!s || s.type !== 'file') throw makeErrno('ENOENT');
    entries.set(resolvedDest, { type: 'file', content: Buffer.from(s.content!), mode: 0o644 });
  });

  const open = vi.fn(async (p: string, flags?: string) => {
    const norm = path.resolve(p);
    let written = Buffer.alloc(0);
    if ((flags === 'r' || flags === 'r+' || flags === undefined) && !entries.has(norm)) {
      throw makeErrno('ENOENT', `ENOENT: ${norm}`);
    }
    return {
      read: vi.fn(async (buffer: Buffer, offset = 0, length = buffer.length, position = 0) => {
        const entry = entries.get(norm);
        if (!entry || entry.type !== 'file' || !entry.content) {
          throw makeErrno('ENOENT', `ENOENT: ${norm}`);
        }
        const src = entry.content;
        const start = Math.max(0, position ?? 0);
        if (start >= src.length || length <= 0) {
          return { bytesRead: 0, buffer };
        }
        const end = Math.min(src.length, start + length);
        const bytesRead = src.copy(buffer, offset, start, end);
        return { bytesRead, buffer };
      }),
      writeFile: vi.fn(async (data: Buffer | string) => {
        written = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8');
      }),
      sync: vi.fn(async () => {}),
      close: vi.fn(async () => {
        if (flags === 'w') {
          entries.set(norm, { type: 'file', content: written, mode: 0o644 });
        }
      }),
    };
  });

  const rename = vi.fn(async (src: string, dest: string) => {
    const ns = path.resolve(src);
    const nd = path.resolve(dest);
    const entry = entries.get(ns);
    if (!entry) throw makeErrno('ENOENT');
    entries.delete(ns);
    entries.set(nd, entry);
  });

  const unlink = vi.fn(async (p: string) => {
    const norm = path.resolve(p);
    if (!entries.has(norm)) throw makeErrno('ENOENT');
    entries.delete(norm);
  });

  const chmod = vi.fn(async (p: string, mode: number) => {
    const entry = entries.get(path.resolve(p));
    if (!entry) throw makeErrno('ENOENT');
    entry.mode = mode;
  });

  const readdir = vi.fn(async (dirPath: string, opts?: { withFileTypes?: boolean }) => {
    const normDir = path.resolve(dirPath);
    if (!entries.has(normDir)) throw makeErrno('ENOENT');
    const results: any[] = [];
    for (const [k, v] of entries.entries()) {
      if (k !== normDir && path.dirname(k) === normDir) {
        const name = path.basename(k);
        if (opts?.withFileTypes) {
          results.push({
            name,
            isFile: () => v.type === 'file',
            isDirectory: () => v.type === 'dir',
            isSymbolicLink: () => v.type === 'symlink' || v.type === 'dangling-symlink',
          });
        } else {
          results.push(name);
        }
      }
    }
    return results;
  });

  const promises = {
    mkdir,
    access,
    stat,
    readFile,
    copyFile,
    open,
    rename,
    unlink,
    chmod,
    readdir,
  };

  // Synchronous methods for SaveMappingManager DI
  const syncFiles = new Map<string, string>();
  const customFs = {
    existsSync: vi.fn((p: string) => syncFiles.has(path.resolve(p)) || entries.has(path.resolve(p))),
    mkdirSync: vi.fn((p: string) => {
      entries.set(path.resolve(p), { type: 'dir' });
    }),
    readFileSync: vi.fn((p: string) => syncFiles.get(path.resolve(p)) ?? ''),
    openSync: vi.fn(() => 1),
    writeSync: vi.fn(),
    fsyncSync: vi.fn(),
    closeSync: vi.fn(),
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
    statSync: vi.fn(() => ({ mode: 0o644 })),
    chmodSync: vi.fn(),
    promises,
  } as unknown as typeof fs;

  return { customFs, promises, entries, syncFiles };
}

function makeConfig(
  customFs: typeof fs,
  overrides: Partial<SaveDataEngineConfig> = {}
): SaveDataEngineConfig {
  return {
    getGamePaths: vi.fn(async () => ({
      exeDir: path.resolve('/game'),
      saveDir: path.resolve('/game/save'),
      dataDir: path.resolve('/game/data'),
      langDataDir: null,
      engine: 'generic',
    })),
    loadMetadata: vi.fn(async () => ({ variables: ['HP'], switches: [] })),
    nowProvider: () => 1700000000000,
    fs: customFs,
    fsPromises: customFs.promises,
    ...overrides,
  };
}

describe('SaveDataEngine', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('loadSave validation, TOCTOU serialization, and schema extraction', () => {
    it('rejects non-regular files, 0-byte files, and files exceeding 64MB default or explicit maxBufferSizeBytes (bypassable via allowLargeSaves / Infinity)', async () => {
      const saveDir = path.resolve('/game/save');
      const { customFs, promises } = createVirtualFs({
        [path.join(saveDir, 'dir.json')]: { type: 'dir' },
        [path.join(saveDir, 'empty.json')]: Buffer.alloc(0),
        [path.join(saveDir, 'big.json')]: Buffer.from('{"gold":1}', 'utf8'),
      });
      const engine = new SaveDataEngine(makeConfig(customFs));

      await expect(engine.loadSave('g1', 'dir.json')).rejects.toThrow(
        'Target save path is not a regular file: dir.json'
      );
      await expect(engine.loadSave('g1', 'empty.json')).rejects.toThrow(
        'Target save file is empty (0 bytes): empty.json'
      );

      // Default 64MB ceiling rejects oversized saves with SAVE_TOO_LARGE:<actual>:<limit>
      promises.stat.mockResolvedValueOnce({
        isFile: () => true,
        isDirectory: () => false,
        size: 64 * 1024 * 1024 + 1,
        mode: 0o644,
        mtimeMs: 0,
      });
      await expect(engine.loadSave('g1', 'big.json')).rejects.toThrow(
        `SAVE_TOO_LARGE:${64 * 1024 * 1024 + 1}:${64 * 1024 * 1024}`
      );

      for (const badMax of [Number.NaN, 0, -1]) {
        promises.stat.mockResolvedValueOnce({
          isFile: () => true,
          isDirectory: () => false,
          size: 64 * 1024 * 1024 + 1,
          mode: 0o644,
          mtimeMs: 0,
        });
        await expect(
          engine.loadSave('g1', 'big.json', { maxBufferSizeBytes: badMax })
        ).rejects.toThrow('SAVE_TOO_LARGE:');
      }

      // Bypass works via allowLargeSaves: true or maxBufferSizeBytes: Infinity
      promises.stat.mockResolvedValueOnce({
        isFile: () => true,
        isDirectory: () => false,
        size: 64 * 1024 * 1024 + 1,
        mode: 0o644,
        mtimeMs: 0,
      });
      await expect(
        engine.loadSave('g1', 'big.json', { allowLargeSaves: true })
      ).resolves.toMatchObject({ fileName: 'big.json' });

      promises.stat.mockResolvedValueOnce({
        isFile: () => true,
        isDirectory: () => false,
        size: 64 * 1024 * 1024 + 1,
        mode: 0o644,
        mtimeMs: 0,
      });
      await expect(
        engine.loadSave('g1', 'big.json', { maxBufferSizeBytes: Number.POSITIVE_INFINITY })
      ).resolves.toMatchObject({ fileName: 'big.json' });

      // Explicit positive maxBufferSizeBytes still enforces the cap
      await expect(
        engine.loadSave('g1', 'big.json', { maxBufferSizeBytes: 5 })
      ).rejects.toThrow('SAVE_TOO_LARGE:10:5');
    });

    it('serializes loadSave against concurrent writeSave via queueWrite (TOCTOU prevention)', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot1.json');
      const { customFs, promises } = createVirtualFs({
        [saveFile]: JSON.stringify({ gold: 100 }),
      });

      const order: string[] = [];
      let releaseWrite!: () => void;
      const writeBarrier = new Promise<void>((res) => {
        releaseWrite = res;
      });

      const origOpen = promises.open.getMockImplementation()!;
      promises.open.mockImplementationOnce(async (p: string, flags?: string) => {
        order.push('write-open');
        await writeBarrier;
        order.push('write-after-barrier');
        return origOpen(p, flags);
      });

      const origStat = promises.stat.getMockImplementation()!;
      promises.stat.mockImplementation(async (p: string) => {
        order.push('load-stat');
        return origStat(p);
      });

      const engine = new SaveDataEngine(makeConfig(customFs));

      const writeP = engine.writeSave('g1', 'slot1.json', { gold: 999 }, { createBackup: false });
      const loadP = engine.loadSave('g1', 'slot1.json');

      await vi.waitFor(() => expect(order).toContain('write-open'));
      expect(order).not.toContain('load-stat');

      releaseWrite();
      await writeP;
      const loaded = await loadP;

      expect(order.indexOf('write-after-barrier')).toBeLessThan(order.indexOf('load-stat'));
      expect(loaded.data.gold).toBe(999);
    });

    it('forwards maxDecompressedBytes, injects _userMappings via DI fs, and returns normalized DTO + data + metadata', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'save.json');
      const { customFs } = createVirtualFs({
        [saveFile]: JSON.stringify({ gold: 500 }),
      });

      let receivedDecodeCtx: any;
      const customFmt: SaveFormatStrategy = {
        strategy: 'pure-json',
        match: (f) => f.endsWith('.json'),
        decode: vi.fn(async (buf, ctx) => {
          receivedDecodeCtx = ctx;
          return JSON.parse(buf.toString('utf8'));
        }),
        encode: vi.fn(async (d) => Buffer.from(JSON.stringify(d))),
      };

      const extractSpy = vi.spyOn(YumeEngine, 'extractSaveSchema');
      const engine = new SaveDataEngine(makeConfig(customFs), [customFmt]);

      const result = await engine.loadSave('g1', 'save.json', { maxDecompressedBytes: 12345 });

      expect(receivedDecodeCtx.maxDecompressedBytes).toBe(12345);
      expect(Array.isArray(result.data._userMappings)).toBe(true);
      expect(extractSpy).toHaveBeenCalledWith(
        'pure-json',
        result.data,
        expect.objectContaining({ gameKey: 'g1', fileName: 'save.json', metadata: result.metadata })
      );
      expect(result.metadata).toEqual({ variables: ['HP'], switches: [] });
    });
  });

  describe('writeSave mutex, surgical updates, error recovery, and no-op guards', () => {
    it('treats empty updates ({}), null, undefined as no-op and rejects 0-byte Buffer before acquiring locks', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot1.json');
      const initialBuf = Buffer.from('{"gold":50}', 'utf8');
      const { customFs, entries, promises } = createVirtualFs({
        [saveFile]: initialBuf,
      });
      const config = makeConfig(customFs);
      const engine = new SaveDataEngine(config);

      await expect(engine.writeSave('g1', 'slot1.json', Buffer.alloc(0))).rejects.toThrow(
        'Cannot write zero-byte save buffer'
      );

      for (const emptyInput of [{}, null, undefined]) {
        const res = await engine.writeSave('g1', 'slot1.json', emptyInput as any);
        expect(res).toEqual({ ok: true });
      }

      expect(config.getGamePaths).not.toHaveBeenCalled();
      expect(promises.open).not.toHaveBeenCalled();
      expect(entries.get(path.resolve(saveFile))?.content).toEqual(initialBuf);
      expect(entries.has(path.resolve(`${saveFile}.bak`))).toBe(false);
      expect(entries.has(path.join(saveDir, '.yumeshelf-backups', 'slot1.json.bak'))).toBe(false);
    });

    it('isolates predecessor mutex rejections and emits sanitized console.debug in non-production', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      const saveDir = path.resolve('/game/save');
      const { customFs } = createVirtualFs({
        [path.join(saveDir, 'slot1.json')]: '{"gold":1}',
      });
      const failFmt: SaveFormatStrategy = {
        match: () => true,
        decode: async (b) => JSON.parse(b.toString()),
        encode: vi
          .fn()
          .mockRejectedValueOnce(new Error('encode boom at C:\\Users\\alice\\secret'))
          .mockResolvedValueOnce(Buffer.from('{"gold":2}')),
      };

      const engine = new SaveDataEngine(makeConfig(customFs, { platform: 'win32' }), [failFmt]);

      const p1 = engine.writeSave('g1', 'slot1.json', { gold: 1 });
      const p2 = engine.writeSave('g1', 'SLOT1.JSON', { gold: 2 });

      await expect(p1).rejects.toThrow('encode boom');
      await expect(p2).resolves.toEqual({ ok: true });

      expect(debugSpy).toHaveBeenCalled();
      expect(JSON.stringify(debugSpy.mock.calls[0])).not.toContain('alice');
    });

    it('closes handle in inner finally and cleans up .tmp file in outer catch when handle.sync rejects with ENOSPC', async () => {
      const saveDir = path.resolve('/game/save');
      const { customFs, promises, entries } = createVirtualFs();
      const closeMock = vi.fn().mockResolvedValue(undefined);
      promises.open.mockResolvedValueOnce({
        read: vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) }),
        writeFile: vi.fn().mockResolvedValue(undefined),
        sync: vi.fn().mockRejectedValue(makeErrno('ENOSPC', 'No space left')),
        close: closeMock,
      });

      const engine = new SaveDataEngine(makeConfig(customFs));
      await expect(engine.writeSave('g1', 'new.json', { gold: 10 })).rejects.toThrow('No space left');

      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(promises.unlink).toHaveBeenCalledTimes(1);
      const leftoverTmp = [...entries.keys()].filter((k) => k.includes('.tmp.'));
      expect(leftoverTmp).toHaveLength(0);
    });

    it('delegates surgical updates with codecOptions and enforces stat/size/0-byte checks', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'empty.json');
      const { customFs, entries, promises } = createVirtualFs({
        [saveFile]: Buffer.alloc(0),
        [path.join(saveDir, 'valid.json')]: Buffer.from('{"gold":10}', 'utf8'),
      });

      const engine = new SaveDataEngine(makeConfig(customFs));

      await expect(
        engine.writeSave('g1', 'empty.json', { 'default:gold': 99 }, { isUpdates: true })
      ).rejects.toThrow('Target save file on disk is empty (0 bytes): empty.json');

      promises.stat.mockResolvedValueOnce({
        isFile: () => true,
        isDirectory: () => false,
        size: 64 * 1024 * 1024 + 1,
        mode: 0o644,
        mtimeMs: 0,
      });
      await expect(
        engine.writeSave('g1', 'valid.json', { 'default:gold': 99 }, { maxBufferSizeBytes: 5 })
      ).rejects.toThrow('Save file exceeds maximum allowed size');

      const applySpy = vi
        .spyOn(YumeEngine, 'applySaveUpdates')
        .mockResolvedValueOnce(Buffer.from('{"gold":99}', 'utf8'));

      const res = await engine.writeSave('g1', 'valid.json', { 'default:gold': 99 });
      expect(res).toEqual({ ok: true });
      expect(entries.has(path.join(saveDir, '.yumeshelf-backups', 'valid.json.bak'))).toBe(true);
      expect(entries.has(path.join(saveDir, 'valid.json.bak'))).toBe(false);
      expect(applySpy).toHaveBeenCalledWith(
        'pure-json',
        expect.any(Buffer),
        { 'default:gold': 99 },
        expect.objectContaining({
          exeDir: path.resolve('/game'),
          dataDir: path.resolve('/game/data'),
          fileName: 'valid.json',
          savePath: path.join(saveDir, 'valid.json'),
        })
      );
    });

    it('guards Buffer.isBuffer in sanitizeSaveData so binary buffers are not spread into objects', () => {
      const { customFs } = createVirtualFs();
      const engine = new SaveDataEngine(makeConfig(customFs));
      const buf = Buffer.from([1, 2, 3]);
      expect(engine.sanitizeSaveData(buf)).toBe(buf);
    });
  });

  describe('renameSave deadlock prevention, case-only renames, and backup purging', () => {
    it('handles case-only rename on win32 with single mutex lock without deadlock and migrates .bak in .yumeshelf-backups/', async () => {
      const saveDir = path.resolve('/game/save');
      const backupDir = path.join(saveDir, '.yumeshelf-backups');
      const { customFs, entries } = createVirtualFs({
        [path.join(saveDir, 'slot1.json')]: '{"gold":1}',
        [path.join(backupDir, 'slot1.json.bak')]: '{"gold":0}',
      });
      const engine = new SaveDataEngine(makeConfig(customFs, { platform: 'win32' }));

      const res = await engine.renameSave('g1', 'slot1.json', 'Slot1.json');
      expect(res).toEqual({ ok: true, renamed: true, fileName: 'Slot1.json' });
      expect(entries.has(path.join(saveDir, 'Slot1.json'))).toBe(true);
      expect(entries.has(path.join(backupDir, 'Slot1.json.bak'))).toBe(true);
    });

    it('prevents AB-BA deadlocks via lexicographical lock ordering and purges stale target .bak on overwrite', async () => {
      const saveDir = path.resolve('/game/save');
      const backupDir = path.join(saveDir, '.yumeshelf-backups');
      const { customFs, entries } = createVirtualFs({
        [path.join(saveDir, 'a.json')]: '{"a":1}',
        [path.join(saveDir, 'b.json')]: '{"b":1}',
        [path.join(backupDir, 'b.json.bak')]: '{"b":0}',
      });
      const engine = new SaveDataEngine(makeConfig(customFs, { platform: 'linux' }));

      // Same-name identity
      expect(await engine.renameSave('g1', 'a.json', 'a.json')).toEqual({
        ok: true,
        renamed: false,
        fileName: 'a.json',
      });

      // Collision with overwrite=false
      expect(await engine.renameSave('g1', 'a.json', 'b.json', false)).toEqual({
        ok: false,
        error: 'FILE_EXISTS',
        message: 'Target save file already exists: b.json',
      });

      // Overwrite=true purges stale b.json.bak because a.json.bak does not exist
      const res = await engine.renameSave('g1', 'a.json', 'b.json', true);
      expect(res).toEqual({ ok: true, renamed: true, fileName: 'b.json' });
      expect(entries.has(path.join(backupDir, 'b.json.bak'))).toBe(false);
    });

    it('preserves target .bak if overwrite rename fails before replacement completes', async () => {
      const saveDir = path.resolve('/game/save');
      const backupDir = path.join(saveDir, '.yumeshelf-backups');
      const { customFs, entries, promises } = createVirtualFs({
        [path.join(saveDir, 'a.json')]: '{"a":1}',
        [path.join(saveDir, 'b.json')]: '{"b":1}',
        [path.join(backupDir, 'b.json.bak')]: '{"b":0}',
      });
      const engine = new SaveDataEngine(makeConfig(customFs, { platform: 'linux' }));
      promises.rename.mockRejectedValue(makeErrno('EACCES', 'EACCES: locked'));

      await expect(engine.renameSave('g1', 'a.json', 'b.json', true)).rejects.toThrow('EACCES');
      expect(entries.has(path.join(backupDir, 'b.json.bak'))).toBe(true);
    });
  });

  describe('listSaveFiles filtering, symlink checks, and non-blocking sweep', () => {
    it('filters directories (including .yumeshelf-backups), dangling symlinks, .tmp., and .corrupt., sorts naturally, and catches sweep EACCES', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const saveDir = path.resolve('/game/save');
      const { customFs, promises } = createVirtualFs({
        [path.join(saveDir, 'save10.json')]: '{}',
        [path.join(saveDir, 'save2.json')]: '{}',
        [path.join(saveDir, 'folder.json')]: { type: 'dir' },
        [path.join(saveDir, '.yumeshelf-backups')]: { type: 'dir' },
        [path.join(saveDir, 'broken.json')]: { type: 'dangling-symlink' },
        [path.join(saveDir, 'save1.json.tmp.123')]: '{}',
        [path.join(saveDir, 'save1.json.corrupt.123')]: '{}',
      });

      // First readdir (withFileTypes: true) succeeds; second readdir (from sweepOrphanedSaveTmpFiles) rejects EACCES
      const origReaddir = promises.readdir.getMockImplementation()!;
      promises.readdir
        .mockImplementationOnce((dir, opts) => origReaddir(dir, opts))
        .mockRejectedValueOnce(makeErrno('EACCES', 'EACCES: C:\\Users\\alice\\save'));

      const engine = new SaveDataEngine(makeConfig(customFs));
      const files = await engine.listSaveFiles('g1');

      expect(files).toEqual(['save2.json', 'save10.json']);
      await expect(engine.lastSweepPromise).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();
      expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('alice');
    });
  });

  describe('createSaveEditorService(config) direct writeSaveData & sanitized error logging', () => {
    it('unpacks both single-object WriteSaveDataPayload and 4-positional arguments in writeSaveData', async () => {
      const saveDir = path.resolve('/game/save');
      const { customFs } = createVirtualFs({
        [path.join(saveDir, 'slot1.json')]: '{"gold":10}',
      });

      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: vi.fn(async () => ({ exePath: path.resolve('/game/Game.exe') })),
        },
        saveFolderResolver: {
          resolveSaveFolder: vi.fn(async () => ({ path: saveDir, engine: 'generic' })),
        },
        translationsDir: path.resolve('/mock-translations'),
        fsPromises: customFs.promises,
      });

      const res1 = await service.writeSaveData({
        gameKey: 'g1',
        fileName: 'slot1.json',
        data: { gold: 42 },
        options: { createBackup: false },
      });
      expect(res1).toEqual({ ok: true });

      const res2 = await service.writeSaveData('g1', 'slot1.json', { gold: 84 }, { createBackup: false });
      expect(res2).toEqual({ ok: true });

      const applySpy = vi
        .spyOn(YumeEngine, 'applySaveUpdates')
        .mockResolvedValue(Buffer.from('{"gold":128}', 'utf8'));

      const res3 = await service.writeSaveData({
        gameKey: 'g1',
        fileName: 'slot1.json',
        updates: { 'default:gold': 128 },
        options: { createBackup: false },
      });
      expect(res3).toEqual({ ok: true });

      const res4 = await service.writeSaveData('g1', 'slot1.json', { 'default:gold': 256 }, { createBackup: false });
      expect(res4).toEqual({ ok: true });
      expect(applySpy).toHaveBeenCalledTimes(2);
      expect('updateMapping' in service).toBe(false);
    });

    it('scrubs paths/usernames with sanitizeUserPaths in listSaveFiles, renameSaveFile, and deleteSaveFile errors', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { customFs } = createVirtualFs();

      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: vi.fn(async () => {
            throw new Error('DB fail at C:\\Users\\alice\\db.json');
          }),
        },
        saveFolderResolver: {
          resolveSaveFolder: vi.fn(),
        },
        translationsDir: path.resolve('/mock-translations'),
        fsPromises: customFs.promises,
      });

      await expect(service.listSaveFiles('C:\\Users\\alice\\game')).rejects.toThrow('DB fail');
      await expect(service.renameSaveFile('g1', 'C:\\Users\\alice\\a.json', 'b.json')).rejects.toThrow('DB fail');
      await expect(service.deleteSaveFile('g1', 'C:\\Users\\alice\\a.json')).rejects.toThrow('DB fail');

      expect(errSpy).toHaveBeenCalledTimes(3);
      for (const call of errSpy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('alice');
        expect(JSON.stringify(call)).toContain('<USER_DIR>');
      }
    });
  });

  describe('Flash .sol (AMF3) integration', () => {
    function encodeU29(value: number): Buffer {
      const v = value >>> 0;
      if (v < 0x80) return Buffer.from([v]);
      if (v < 0x4000) return Buffer.from([(v >> 7) | 0x80, v & 0x7f]);
      if (v < 0x200000) return Buffer.from([(v >> 14) | 0x80, ((v >> 7) | 0x80) & 0xff, v & 0x7f]);
      return Buffer.from([
        (v >> 22) | 0x80,
        ((v >> 15) | 0x80) & 0xff,
        ((v >> 8) | 0x80) & 0xff,
        v & 0xff,
      ]);
    }

    function encodeAmf3InlineStr(s: string): Buffer {
      if (s === '') return Buffer.from([0x01]);
      const b = Buffer.from(s, 'utf8');
      return Buffer.concat([encodeU29((b.length << 1) | 1), b]);
    }

    function buildAmf3SolFixture(soName: string, savedAtMs: number, gold: number, heroName: string): Buffer {
      const amf3Int29 = Buffer.concat([Buffer.from([0x04]), encodeU29(gold & 0x1fffffff)]);
      const amf3Date = Buffer.alloc(10);
      amf3Date[0] = 0x08;
      amf3Date[1] = 0x01;
      amf3Date.writeDoubleBE(savedAtMs, 2);
      const amf3Str = Buffer.concat([Buffer.from([0x06]), encodeAmf3InlineStr(heroName)]);

      const body = Buffer.concat([
        encodeAmf3InlineStr('gold'),
        amf3Int29,
        Buffer.from([0x00]),
        encodeAmf3InlineStr('savedAt'),
        amf3Date,
        Buffer.from([0x00]),
        encodeAmf3InlineStr('heroName'),
        amf3Str,
        Buffer.from([0x00]),
      ]);

      const soNameBuf = Buffer.from(soName, 'utf8');
      const headerLen = 2 + 4 + 4 + 6 + 2 + soNameBuf.length + 4;
      const header = Buffer.alloc(headerLen);
      let pos = 0;
      header.writeUInt16BE(0x00bf, pos);
      pos += 2;
      header.writeUInt32BE(headerLen + body.length - 6, pos);
      pos += 4;
      header.write('TCSO', pos, 4, 'ascii');
      pos += 4;
      Buffer.from([0x00, 0x04, 0x00, 0x00, 0x00, 0x00]).copy(header, pos);
      pos += 6;
      header.writeUInt16BE(soNameBuf.length, pos);
      pos += 2;
      soNameBuf.copy(header, pos);
      pos += soNameBuf.length;
      header.writeUInt32BE(3, pos);
      return Buffer.concat([header, body]);
    }

    it('lists .sol files, sniffs rawData LSO headers on loadSave, skips config.loadMetadata, and preserves Date/int29 across surgical and full-object writeSave', async () => {
      const savedAtMs = Date.UTC(2026, 0, 15, 12, 30, 0);
      const initialSol = buildAmf3SolFixture('slot1', savedAtMs, 500, 'Aria');
      const saveDir = path.resolve('/game/save');
      const backupDir = path.join(saveDir, '.yumeshelf-backups');

      const { customFs, entries } = createVirtualFs({
        [path.join(saveDir, 'slot1.sol')]: initialSol,
        [path.join(saveDir, 'save.dat')]: initialSol,
      });

      const config = makeConfig(customFs);
      const engine = new SaveDataEngine(config);

      // listSaveFiles() calls fmt.match(name) without rawData: .sol is listed, non-.sol save.dat is intentionally omitted
      const listed = await engine.listSaveFiles('g1');
      expect(listed).toEqual(['slot1.sol']);

      // Explicit rawData sniffing delegation on non-.sol filename
      expect(flashSolFormat.match('save.dat')).toBe(false);
      expect(flashSolFormat.match('save.dat', initialSol)).toBe(true);

      const sniffedLoad = await engine.loadSave('g1', 'save.dat');
      expect(sniffedLoad.metadata.gameTitle).toBe('Flash (.sol) Save');
      expect(sniffedLoad.data.gold).toBe(500);
      expect(sniffedLoad.data.savedAt).toBeInstanceOf(Date);
      expect((sniffedLoad.data.savedAt as Date).getTime()).toBe(savedAtMs);
      expect(config.loadMetadata).not.toHaveBeenCalled();

      // Load .sol by extension
      const loaded = await engine.loadSave('g1', 'slot1.sol');
      expect(loaded.metadata.gameTitle).toBe('Flash (.sol) Save');
      expect(config.loadMetadata).not.toHaveBeenCalled();
      expect(loaded.data.savedAt).toBeInstanceOf(Date);

      const wireMetaSym = Symbol.for('yumeshelf.flashSolWireMeta');
      const initialMeta = loaded.data[wireMetaSym] as {
        datePaths: Map<string, { marker: string }>;
        numberKinds: Map<string, string>;
      };
      expect(initialMeta.datePaths.get('savedAt')?.marker).toBe('amf3');
      expect(initialMeta.numberKinds.get('gold')).toBe('int29');

      // Surgical writeSave (isUpdates: true) + .yumeshelf-backups creation
      const surgicalRes = await engine.writeSave(
        'g1',
        'slot1.sol',
        { 'variables:gold': 999 },
        { isUpdates: true }
      );
      expect(surgicalRes).toEqual({ ok: true });
      const bakEntry = entries.get(path.join(backupDir, 'slot1.sol.bak'));
      expect(bakEntry?.content).toEqual(initialSol);

      const afterSurgical = await engine.loadSave('g1', 'slot1.sol');
      expect(afterSurgical.data.gold).toBe(999);
      expect(afterSurgical.data.heroName).toBe('Aria');
      expect(afterSurgical.data.savedAt).toBeInstanceOf(Date);
      expect((afterSurgical.data.savedAt as Date).getTime()).toBe(savedAtMs);
      const surgicalMeta = afterSurgical.data[wireMetaSym] as {
        datePaths: Map<string, { marker: string }>;
        numberKinds: Map<string, string>;
      };
      expect(surgicalMeta.datePaths.get('savedAt')?.marker).toBe('amf3');
      expect(surgicalMeta.numberKinds.get('gold')).toBe('int29');

      // Full-object writeSave (isUpdates: false)
      const fullObj = afterSurgical.data;
      fullObj.gold = 1234;
      const fullRes = await engine.writeSave('g1', 'slot1.sol', fullObj, { isUpdates: false });
      expect(fullRes).toEqual({ ok: true });

      const afterFull = await engine.loadSave('g1', 'slot1.sol');
      expect(afterFull.data.gold).toBe(1234);
      expect(afterFull.data.heroName).toBe('Aria');
      expect(afterFull.data.savedAt).toBeInstanceOf(Date);
      expect((afterFull.data.savedAt as Date).getTime()).toBe(savedAtMs);
      const fullMeta = afterFull.data[wireMetaSym] as {
        datePaths: Map<string, { marker: string }>;
        numberKinds: Map<string, string>;
      };
      expect(fullMeta.datePaths.get('savedAt')?.marker).toBe('amf3');
      expect(fullMeta.numberKinds.get('gold')).toBe('int29');
    });
  });

  describe('Unity ES3 (.es3 & extensionless) Sniffing, Round-Trip & Rename', () => {
    it('lists .es3 and extensionless Unity ES3 files via bounded header sniffing without full readFile, tolerates ENOENT/EPERM, and preserves unity engine with saveFolderOverride', async () => {
      const saveDir = path.resolve('/game/save');
      const es3Plain = Buffer.from('{3200030:{"__type":"System.Int32","value":42}}', 'utf8');
      const es3Encrypted = await YumeEngine.encodeSaveFile(
        'unity-es3',
        await YumeEngine.decodeSaveFile('unity-es3', es3Plain, { fileName: 'GameSaveSlot_0' }),
        { fileName: 'GameSaveSlot_0', options: { password: 'test-es3-password' } }
      );

      const vfs = createVirtualFs({
        [path.join(saveDir, 'SaveFile.es3')]: es3Plain,
        [path.join(saveDir, 'GameSaveSlot_0')]: es3Encrypted,
        [path.join(saveDir, 'Player.log')]: Buffer.from('Mono path[0] = ...', 'utf8'),
        [path.join(saveDir, 'README')]: Buffer.from('This is a plain text readme with 48 bytes total!!', 'utf8'),
        [path.join(saveDir, 'random_blob')]: Buffer.alloc(17, 0xab),
        [path.join(saveDir, 'SubFolder')]: { type: 'dir' },
        [path.join(saveDir, 'LockedSlot')]: Buffer.alloc(32, 0xcd),
      });

      const originalReaddir = vfs.promises.readdir;
      const readdirSpy = vi.fn(async (dir: string, opts?: any) => {
        const res = await originalReaddir(dir, opts);
        return [
          ...res,
          { name: 'VanishedSlot', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
        ];
      });
      const originalStat = vfs.promises.stat;
      const statSpy = vi.fn(async (p: string) => {
        if (path.basename(p) === 'LockedSlot') {
          throw makeErrno('EPERM', 'EPERM: operation not permitted');
        }
        return originalStat(p);
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const engine = new SaveDataEngine({
          getGamePaths: async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'unity',
          }),
          loadMetadata: async () => ({}),
          fsPromises: { ...vfs.promises, readdir: readdirSpy, stat: statSpy } as any,
        });

        const listed = await engine.listSaveFiles('g1');
        expect(listed).toEqual(['GameSaveSlot_0', 'SaveFile.es3']);
        expect(vfs.promises.readFile).not.toHaveBeenCalled();

        // VanishedSlot (ENOENT) should not warn; LockedSlot (EPERM) should warn once with sanitized fields
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][1]).toMatchObject({
          fileName: 'LockedSlot',
          code: 'EPERM',
        });

        // Non-Unity directory should NOT list extensionless files
        const nonUnityEngine = new SaveDataEngine({
          getGamePaths: async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'rpgmaker',
          }),
          loadMetadata: async () => ({}),
          fsPromises: vfs as any,
        });
        expect(await nonUnityEngine.listSaveFiles('g1')).toEqual(['SaveFile.es3']);
      } finally {
        warnSpy.mockRestore();
      }

      // Verify getGamePaths preserves unity engine when saveFolderOverride is set
      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: async () => ({
            exePath: path.resolve('/game/Game.exe'),
            engine: 'Unity',
            saveFolderOverride: saveDir,
          }),
        },
        saveFolderResolver: {
          resolveSaveFolder: async () => ({ path: saveDir, engine: 'user-override' }),
        },
        fsPromises: vfs as any,
      });
      const serviceFiles = await service.listSaveFiles('g1');
      expect(serviceFiles).toContain('GameSaveSlot_0');
      expect(serviceFiles).toContain('SaveFile.es3');
    });

    it('supports loadSave, surgical and non-surgical writeSave, and renameSave on encrypted extensionless Unity ES3 files', async () => {
      const saveDir = path.resolve('/game/save');
      const password = 'es3-slot-password';
      const initialPlain = Buffer.from('{3200030:{"__type":"System.Int32","value":100},"heroName":{"__type":"System.String","value":"Yume"}}', 'utf8');
      const iv = crypto.randomBytes(16);
      const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      const encryptedBuf = Buffer.concat([iv, cipher.update(initialPlain), cipher.final()]);

      const vfs = createVirtualFs({
        [path.join(saveDir, 'GameSaveSlot_0')]: encryptedBuf,
      });

      const engine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'unity',
          }),
        })
      );

      const loaded = await engine.loadSave('g1', 'GameSaveSlot_0', { password });
      expect(loaded.data['3200030'].value).toBe(100);
      expect(loaded.data.heroName.value).toBe('Yume');

      // Surgical writeSave (isUpdates: true)
      const surgicalRes = await engine.writeSave(
        'g1',
        'GameSaveSlot_0',
        { 'variables:3200030': 250 },
        { isUpdates: true, password }
      );
      expect(surgicalRes).toEqual({ ok: true });
      const afterSurgical = await engine.loadSave('g1', 'GameSaveSlot_0', { password });
      expect(afterSurgical.data['3200030'].value).toBe(250);

      // Non-surgical writeSave (isUpdates: false) preserving ES3_WIRE_META Symbol via sanitizeSaveData
      const fullObj = afterSurgical.data;
      fullObj['3200030'].value = 500;
      const fullRes = await engine.writeSave('g1', 'GameSaveSlot_0', fullObj, { isUpdates: false, password });
      expect(fullRes).toEqual({ ok: true });

      const afterFull = await engine.loadSave('g1', 'GameSaveSlot_0', { password });
      expect(afterFull.data['3200030'].value).toBe(500);
      const es3MetaSym = Symbol.for('yumeshelf.es3WireMeta');
      expect(afterFull.data[es3MetaSym]).toBeDefined();
      expect(afterFull.data[es3MetaSym].encrypted).toBe(true);

      // Rename extensionless Unity ES3 file without calling full readFile
      vfs.promises.readFile.mockClear();
      const renameRes = await engine.renameSave('g1', 'GameSaveSlot_0', 'GameSaveSlot_1');
      expect(renameRes).toEqual({ ok: true, renamed: true, fileName: 'GameSaveSlot_1' });
      expect(vfs.promises.readFile).not.toHaveBeenCalled();

      const reloadedRenamed = await engine.loadSave('g1', 'GameSaveSlot_1', { password });
      expect(reloadedRenamed.data['3200030'].value).toBe(500);
    });
  });

  describe('Unity ES3 (.dat) & IL2CPP Auto-Key Integration, Listing & Rename Parity', () => {
    function buildSyntheticIl2CppMetadata(entries: string[]): Buffer {
      const headerSize = 24;
      const dataChunks: Buffer[] = [];
      const tableBuf = Buffer.alloc(entries.length * 8);
      let cursor = 0;

      for (let i = 0; i < entries.length; i += 1) {
        const raw = Buffer.from(entries[i]!, 'utf8');
        tableBuf.writeUInt32LE(raw.length, i * 8);
        tableBuf.writeUInt32LE(cursor, i * 8 + 4);
        dataChunks.push(raw);
        cursor += raw.length;
      }

      const dataBuf = Buffer.concat(dataChunks);
      const stringLiteralOffset = headerSize;
      const stringLiteralSize = tableBuf.length;
      const stringLiteralDataOffset = headerSize + stringLiteralSize;
      const stringLiteralDataSize = dataBuf.length;

      const header = Buffer.alloc(headerSize);
      header.writeUInt32LE(0xfab11baf >>> 0, 0x00);
      header.writeUInt32LE(29, 0x04);
      header.writeUInt32LE(stringLiteralOffset, 0x08);
      header.writeUInt32LE(stringLiteralSize, 0x0c);
      header.writeUInt32LE(stringLiteralDataOffset, 0x10);
      header.writeUInt32LE(stringLiteralDataSize, 0x14);

      return Buffer.concat([header, tableBuf, dataBuf]);
    }

    function encryptEs3Payload(plainText: string, password: string): Buffer {
      const iv = crypto.randomBytes(16);
      const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([iv, cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
    }

    function decryptEs3Payload(encryptedBuf: Buffer, password: string): string {
      const iv = encryptedBuf.subarray(0, 16);
      const ciphertext = encryptedBuf.subarray(16);
      const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
      const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    }

    it('supports listSaveFiles, IL2CPP global-metadata.dat auto-key loadSave, surgical writeSave, and renameSave on .dat saves via createSaveEditorService', async () => {
      const exePath = path.resolve('/game/Il2CppGame.exe');
      const saveDir = path.resolve('/game/save');
      const metadataPath = path.resolve('/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat');
      const password = '12@3hga%^59';
      const plainWire =
        '{3200030:{"__type":"System.Int32","value":42},{"x":0,"y":0}:{"__type":"CellData","value":{"hp":100}}}';
      const encryptedDat = encryptEs3Payload(plainWire, password);
      const binaryFormatterDat = Buffer.alloc(32);
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]).copy(binaryFormatterDat, 0);

      const metadataBuf = buildSyntheticIl2CppMetadata([
        'UnityEngine.CoreModule',
        'https://example.com/status',
        password,
        'System.Collections.Generic.Dictionary',
      ]);

      const vfs = createVirtualFs({
        [exePath]: Buffer.from('MZ'),
        [metadataPath]: metadataBuf,
        [path.join(saveDir, 'ConfigData.dat')]: encryptedDat,
        [path.join(saveDir, 'GameRunData.dat.bak')]: encryptedDat,
        [path.join(saveDir, 'BinaryFormatterProbe.dat')]: binaryFormatterDat,
      });

      const extractSpy = vi.spyOn(YumeEngine, 'extractEs3PasswordCandidates');
      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: vi.fn(async () => ({ exePath, engine: 'Unity' })),
          setGameEs3Password: vi.fn(),
        },
        saveFolderResolver: {
          resolveSaveFolder: vi.fn(async () => ({ path: saveDir, engine: ' Unity ' })),
        },
        translationsDir: path.resolve('/mock-translations'),
        fs: vfs.customFs,
        fsPromises: vfs.customFs.promises,
      });

      const listed = await service.listSaveFiles('g1');
      expect(listed).toEqual(['ConfigData.dat']);

      const loaded = await service.loadSaveData('g1', 'ConfigData.dat');
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(loaded.strategy).toBe('unity-es3');
      expect(loaded.data['3200030'].value).toBe(42);
      expect(loaded.data['{"x":0,"y":0}'].value).toEqual({ hp: 100 });

      const writeRes = await service.writeSaveData({
        gameKey: 'g1',
        fileName: 'ConfigData.dat',
        updates: { 'variables:3200030': 99 },
        options: { isUpdates: true },
      });
      expect(writeRes).toEqual({ ok: true });

      const rewrittenRaw = vfs.entries.get(path.join(saveDir, 'ConfigData.dat'))?.content;
      expect(rewrittenRaw).toBeDefined();
      const decryptedWire = decryptEs3Payload(rewrittenRaw!, password);
      expect(decryptedWire).toContain('{"x":0,"y":0}:{');
      expect(decryptedWire).not.toContain('"{\\"x\\":0,\\"y\\":0}"');

      const reloaded = await service.loadSaveData('g1', 'ConfigData.dat');
      expect(reloaded.data['3200030'].value).toBe(99);
      expect(reloaded.data['{"x":0,"y":0}'].value).toEqual({ hp: 100 });

      const renameRes = await service.renameSaveFile('g1', 'ConfigData.dat', 'ConfigDataRenamed.dat');
      expect(renameRes).toEqual({ ok: true, renamed: true, fileName: 'ConfigDataRenamed.dat' });

      const afterRename = await service.loadSaveData('g1', 'ConfigDataRenamed.dat');
      expect(afterRename.data['3200030'].value).toBe(99);

      await expect(
        service.renameSaveFile('g1', 'BinaryFormatterProbe.dat', 'Rejected.dat')
      ).rejects.toThrow('Unsupported save file format');
    });

    it('handles mixed-case/whitespace Unity engine names in SaveDataEngine listSaveFiles and renameSave and rejects BinaryFormatter .dat renames', async () => {
      const saveDir = path.resolve('/game/save');
      const password = 'unity-dat-whitespace-key';
      const encryptedDat = encryptEs3Payload(
        '{3200030:{"__type":"System.Int32","value":7}}',
        password
      );
      const binaryFormatterDat = Buffer.alloc(32);
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]).copy(binaryFormatterDat, 0);

      const vfs = createVirtualFs({
        [path.join(saveDir, 'Slot1.dat')]: encryptedDat,
        [path.join(saveDir, 'Slot1.dat.bak')]: encryptedDat,
        [path.join(saveDir, 'BinaryFormatter.dat')]: binaryFormatterDat,
      });

      let currentEngine = ' Unity ';
      const engine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: currentEngine,
          }),
        })
      );

      expect(await engine.listSaveFiles('g1')).toEqual(['Slot1.dat']);
      expect(await engine.renameSave('g1', 'Slot1.dat', 'Slot2.dat')).toEqual({
        ok: true,
        renamed: true,
        fileName: 'Slot2.dat',
      });

      currentEngine = 'Unity';
      await expect(
        engine.renameSave('g1', 'BinaryFormatter.dat', 'RenamedBinary.dat')
      ).rejects.toThrow('Unsupported save file format');
    });

    it('isolates onEs3CandidateMatched throws outside the ES3 candidate retry try/catch symmetrically across loadSave and surgical writeSave', async () => {
      const exePath = path.resolve('/game/Il2CppGame.exe');
      const saveDir = path.resolve('/game/save');
      const metadataPath = path.resolve('/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat');
      const saveFile = path.join(saveDir, 'Save01.dat');
      const validPassword = 'es3-match-pass';
      const initialBuf = encryptEs3Payload(
        '{"hp":{"__type":"System.Int32","value":100}}',
        validPassword
      );
      const callbackErr = new SaveCodecError('Simulated ES3 match callback failure', 'ES3_KEY_INVALID');

      const vfs = createVirtualFs({
        [exePath]: Buffer.from('MZ', 'ascii'),
        [metadataPath]: buildSyntheticIl2CppMetadata([validPassword, 'unused-second-candidate']),
        [saveFile]: Buffer.from(initialBuf),
      });
      const countMetaOpens = () =>
        vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat')).length;

      const engine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: vi.fn(async () => ({
            exeDir: path.dirname(exePath),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'unity',
          })),
        })
      );

      const resolveEs3Candidates = vi.fn(async () => [validPassword, 'unused-second-candidate']);

      // loadSave: strictly rethrows callbackErr without continuing or falling through to Unity AES
      let loadCaught: unknown;
      try {
        await engine.loadSave('g1', 'Save01.dat', {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          resolveEs3Candidates,
          onEs3CandidateMatched: () => {
            throw callbackErr;
          },
        });
      } catch (err) {
        loadCaught = err;
      }
      expect(loadCaught).toBe(callbackErr);
      expect(countMetaOpens()).toBe(0);

      // surgical writeSave: strictly rethrows callbackErr, never falls through, and leaves vfs.entries unchanged
      let writeCaught: unknown;
      try {
        await engine.writeSave(
          'g1',
          'Save01.dat',
          { 'variables:hp': 999 },
          {
            isUpdates: true,
            createBackup: false,
            exePath,
            fileSystem: adaptFileSystem(vfs.customFs.promises),
            resolveEs3Candidates,
            onEs3CandidateMatched: () => {
              throw callbackErr;
            },
          }
        );
      } catch (err) {
        writeCaught = err;
      }
      expect(writeCaught).toBe(callbackErr);
      expect(countMetaOpens()).toBe(0);
      expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(initialBuf)).toBe(true);
      expect([...vfs.entries.keys()].some((k) => k.includes('.tmp.'))).toBe(false);
    });
  });

  describe('RPG Maker RGSS (.rxdata / .rvdata2) integration & metadata caching', () => {
    function buildRgssV3Archive(entries: Array<{ name: string; data: Buffer }>): Buffer {
      const advanceKey = (k: number) => (Math.imul(k, 7) + 3) >>> 0;
      const seed = 0x12345678 >>> 0;
      const tableKey = (Math.imul(seed, 9) + 3) >>> 0;

      const header = Buffer.alloc(12);
      Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00, 0x03]).copy(header, 0);
      header.writeUInt32LE(seed, 8);

      const encodedNames = entries.map((e) => Buffer.from(e.name, 'utf8'));
      let tableSize = 12 + 4;
      for (const nameBuf of encodedNames) {
        tableSize += 16 + nameBuf.length;
      }

      let currentDataOffset = tableSize;
      const tableChunks: Buffer[] = [header];
      const dataChunks: Buffer[] = [];

      for (let idx = 0; idx < entries.length; idx += 1) {
        const entry = entries[idx]!;
        const nameBuf = encodedNames[idx]!;
        const startKey = (0x01020304 + idx * 0x1111) >>> 0;

        const meta = Buffer.alloc(16);
        meta.writeUInt32LE((currentDataOffset ^ tableKey) >>> 0, 0);
        meta.writeUInt32LE((entry.data.length ^ tableKey) >>> 0, 4);
        meta.writeUInt32LE((startKey ^ tableKey) >>> 0, 8);
        meta.writeUInt32LE((nameBuf.length ^ tableKey) >>> 0, 12);
        tableChunks.push(meta);

        const encName = Buffer.alloc(nameBuf.length);
        for (let i = 0; i < nameBuf.length; i += 1) {
          encName[i] = nameBuf[i]! ^ ((tableKey >>> ((i % 4) * 8)) & 0xff);
        }
        tableChunks.push(encName);

        const encData = Buffer.alloc(entry.data.length);
        let dataKey = startKey >>> 0;
        for (let i = 0; i < entry.data.length; i += 1) {
          const shift = (i & 3) * 8;
          encData[i] = entry.data[i]! ^ ((dataKey >>> shift) & 0xff);
          if ((i & 3) === 3) {
            dataKey = advanceKey(dataKey);
          }
        }
        dataChunks.push(encData);
        currentDataOffset += entry.data.length;
      }

      const term = Buffer.alloc(4);
      term.writeUInt32LE((0 ^ tableKey) >>> 0, 0);
      tableChunks.push(term);

      return Buffer.concat([...tableChunks, ...dataChunks]);
    }

    function buildRgssSystemBinary(opts: {
      title: string;
      var1: string;
      sw1: string;
    }): Buffer {
      const sys = new RubyObject(Symbol.for('RPG::System'));
      sys['@game_title'] = opts.title;
      sys['@variables'] = [null, opts.var1, 'Kills'];
      sys['@switches'] = [null, opts.sw1, 'BossDefeated'];
      return Buffer.from(dumpAllRubyMarshal([sys]));
    }

    function buildRgssDbArray(className: string, names: Array<string | null>): Buffer {
      const arr: Array<RubyObject | null> = names.map((name, idx) => {
        if (name === null) return null;
        const obj = new RubyObject(Symbol.for(className));
        obj['@id'] = new RubyInteger(idx);
        obj['@name'] = name;
        return obj;
      });
      return Buffer.from(dumpAllRubyMarshal([arr]));
    }

    function buildRgssSaveBinary(): Buffer {
      const sys = new RubyObject(Symbol.for('Game_System'));
      sys['@save_count'] = new RubyInteger(3);

      const switches = new RubyObject(Symbol.for('Game_Switches'));
      switches['@data'] = [null, false, true];

      const variables = new RubyObject(Symbol.for('Game_Variables'));
      variables['@data'] = [null, new RubyInteger(10), new RubyInteger(20)];

      const selfSwitches = new RubyObject(Symbol.for('Game_SelfSwitches'));
      selfSwitches['@data'] = new RubyHash();

      const party = new RubyObject(Symbol.for('Game_Party'));
      party['@gold'] = new RubyInteger(500);
      party['@steps'] = new RubyInteger(42);
      const items = new RubyHash();
      items.set(new RubyInteger(1), new RubyInteger(5));
      party['@items'] = items;
      party['@weapons'] = new RubyHash();
      party['@armors'] = new RubyHash();

      const actors = new RubyObject(Symbol.for('Game_Actors'));
      // T_USERDEF ("Table") payload: 0x04 0x08 'u' ':' (5+5) "Table" (4+4) 0x01 0x02 0x03 0x04
      const userDefBuf = Buffer.from([
        0x04, 0x08, 0x75, 0x3a, 0x0a, 0x54, 0x61, 0x62, 0x6c, 0x65, 0x09, 0x01, 0x02, 0x03, 0x04,
      ]);
      actors['@table'] = loadRubyMarshal(userDefBuf);

      return Buffer.from(dumpAllRubyMarshal([sys, switches, variables, selfSwitches, party, actors]));
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('lists, loads with Game.rgss3a metadata (bypassing MV/MZ JSON loader), and performs surgical + full-object writes', async () => {
      const saveDir = path.resolve('/game/save');
      const exeDir = path.resolve('/game');
      const xpExeDir = path.resolve('/game-xp');
      const xpSaveDir = path.join(xpExeDir, 'Save');
      const archiveBuf = buildRgssV3Archive([
        {
          name: 'Data/System.rvdata2',
          data: buildRgssSystemBinary({ title: 'Yume RGSS', var1: 'HeroHP', sw1: 'IntroDone' }),
        },
        { name: 'Data/Items.rvdata2', data: buildRgssDbArray('RPG::Item', [null, 'Potion']) },
        { name: 'Data/Weapons.rvdata2', data: buildRgssDbArray('RPG::Weapon', [null, 'Iron Sword']) },
        { name: 'Data/Armors.rvdata2', data: buildRgssDbArray('RPG::Armor', [null, 'Leather Cap']) },
      ]);

      const vfs = createVirtualFs({
        [path.join(saveDir, 'Save01.rvdata2')]: buildRgssSaveBinary(),
        [path.join(exeDir, 'Game.rgss3a')]: archiveBuf,
        [path.join(xpSaveDir, 'Save02.rxdata')]: buildRgssSaveBinary(),
        [path.join(xpExeDir, 'Data', 'System.rxdata')]: buildRgssSystemBinary({
          title: 'Yume XP',
          var1: 'XpGold',
          sw1: 'XpStart',
        }),
      });

      const loadMetadataSpy = vi.fn(async () => ({ variables: [], switches: [] }));
      const engine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async (key: string) =>
            key === 'g-xp'
              ? {
                  exeDir: xpExeDir,
                  saveDir: xpSaveDir,
                  dataDir: path.join(xpExeDir, 'Data'),
                  langDataDir: null,
                  engine: 'rpg-maker',
                }
              : {
                  exeDir,
                  saveDir,
                  dataDir: path.join(exeDir, 'Data'),
                  langDataDir: null,
                  engine: 'rpg-maker',
                },
          loadMetadata: loadMetadataSpy,
        })
      );

      const files = await engine.listSaveFiles('g1');
      expect(files).toEqual(['Save01.rvdata2']);

      const loaded = await engine.loadSave('g1', 'Save01.rvdata2');
      expect(loadMetadataSpy).not.toHaveBeenCalled();
      expect(loaded.strategy).toBe('rpg-maker-rgss');
      expect(loaded.metadata.gameTitle).toBe('Yume RGSS');
      expect(loaded.metadata.variables).toContain('HeroHP');
      expect(loaded.metadata.switches).toContain('IntroDone');
      expect(loaded.metadata.items).toEqual({ 1: { name: 'Potion' } });
      expect(loaded.metadata.weapons).toEqual({ 1: { name: 'Iron Sword' } });
      expect(loaded.metadata.armors).toEqual({ 1: { name: 'Leather Cap' } });

      // Surgical writeSave preserves .yumeshelf-backups and untouched Game_Actors T_USERDEF payload
      const surgicalRes = await engine.writeSave(
        'g1',
        'Save01.rvdata2',
        { 'variables:1': 99, 'switches:1': true, 'party:gold': 777 },
        { isUpdates: true }
      );
      expect(surgicalRes).toEqual({ ok: true });
      expect(vfs.entries.has(path.join(saveDir, '.yumeshelf-backups', 'Save01.rvdata2.bak'))).toBe(true);

      const afterSurgical = await engine.loadSave('g1', 'Save01.rvdata2');
      const rgssMetaSym = Symbol.for('yumeshelf.rpgMakerRgssWireMeta');
      const wireMeta = afterSurgical.data[rgssMetaSym];
      expect(wireMeta).toBeDefined();
      expect(afterSurgical.data.variables['1']).toBe(99);
      expect(afterSurgical.data.switches['1']).toBe(true);
      expect(afterSurgical.data.party.gold).toBe(777);
      const actorsStream = wireMeta.streams[5] as RubyObject;
      expect(actorsStream['@table']).toBeDefined();
      expect((actorsStream['@table'] as any).data).toEqual(new Uint8Array([1, 2, 3, 4]));

      // Full-object writeSave preserves RGSS_WIRE_META across sanitizeSaveData()
      const fullObj = afterSurgical.data;
      fullObj.variables['1'] = 123;
      const fullRes = await engine.writeSave('g1', 'Save01.rvdata2', fullObj, { isUpdates: false });
      expect(fullRes).toEqual({ ok: true });

      const afterFull = await engine.loadSave('g1', 'Save01.rvdata2');
      expect(afterFull.data[rgssMetaSym]).toBeDefined();
      expect(afterFull.data.variables['1']).toBe(123);

      // .rxdata lifecycle
      const loadedXp = await engine.loadSave('g-xp', 'Save02.rxdata');
      expect(loadedXp.metadata.gameTitle).toBe('Yume XP');
      expect(loadedXp.metadata.variables).toContain('XpGold');
    });

    it('enforces bounded WeakMap LRU caching, mtimeMs invalidation, and { fs } / { fsPromises } bucket sharing', async () => {
      const vfsFiles: Record<string, Buffer | VirtualEntry> = {};
      for (let i = 0; i <= 16; i += 1) {
        const exeDir = path.resolve(`/cache-game-${i}`);
        vfsFiles[path.join(exeDir, 'Data', 'System.rvdata2')] = {
          type: 'file',
          content: buildRgssSystemBinary({
            title: `Game ${i}`,
            var1: `Var_${i}`,
            sw1: `Sw_${i}`,
          }),
          mtimeMs: 1_700_000_000_000 + i,
        };
        vfsFiles[path.join(exeDir, 'Save', 'Save01.rvdata2')] = buildRgssSaveBinary();
      }
      const vfs = createVirtualFs(vfsFiles);

      const loadSpy = vi.spyOn(YumeEngine, 'loadRpgMakerRgssMetadataWithSource');

      const game0Paths = {
        exeDir: path.resolve('/cache-game-0'),
        dataDir: path.resolve('/cache-game-0/Data'),
        saveDir: path.resolve('/cache-game-0/Save'),
        langDataDir: null,
      };

      // (a) Cache reuse across repeated calls and case-variant extensions
      const m0a = await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.rvdata2', {
        fsPromises: vfs.customFs.promises,
      });
      const m0b = await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.RVDATA2', {
        fsPromises: vfs.customFs.promises,
      });
      expect(m0a.gameTitle).toBe('Game 0');
      expect(m0b.gameTitle).toBe('Game 0');
      expect(loadSpy).toHaveBeenCalledTimes(1);

      // (d) { fs: vfs.customFs } shares the same WeakMap cache bucket as { fsPromises: vfs.customFs.promises }
      const m0c = await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.rvdata2', {
        fs: vfs.customFs,
      });
      expect(m0c.gameTitle).toBe('Game 0');
      expect(loadSpy).toHaveBeenCalledTimes(1);

      // (b) Invalidation when mtimeMs changes
      const sys0Path = path.resolve('/cache-game-0/Data/System.rvdata2');
      vfs.entries.set(sys0Path, {
        type: 'file',
        content: buildRgssSystemBinary({
          title: 'Game 0 Updated',
          var1: 'Var_0_Updated',
          sw1: 'Sw_0_Updated',
        }),
        mtimeMs: 1_700_000_999_999,
      });
      const m0Updated = await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.rvdata2', {
        fsPromises: vfs.customFs.promises,
      });
      expect(m0Updated.gameTitle).toBe('Game 0 Updated');
      expect(m0Updated.variables).toContain('Var_0_Updated');
      expect(loadSpy).toHaveBeenCalledTimes(2);

      // (c) Bounded LRU recency-refresh & eviction (capacity = 16)
      loadSpy.mockClear();
      for (let i = 1; i <= 15; i += 1) {
        const p = {
          exeDir: path.resolve(`/cache-game-${i}`),
          dataDir: path.resolve(`/cache-game-${i}/Data`),
          saveDir: path.resolve(`/cache-game-${i}/Save`),
          langDataDir: null,
        };
        await rpgMakerRgssFormat.metadata({}, p, 'Save01.rvdata2', {
          fsPromises: vfs.customFs.promises,
        });
      }
      expect(loadSpy).toHaveBeenCalledTimes(15);

      // Re-read 0 -> cache hit, refreshes 0's recency so 1 becomes oldest
      await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.rvdata2', {
        fsPromises: vfs.customFs.promises,
      });
      expect(loadSpy).toHaveBeenCalledTimes(15);

      // Insert 16 -> evicts 1
      await rpgMakerRgssFormat.metadata(
        {},
        {
          exeDir: path.resolve('/cache-game-16'),
          dataDir: path.resolve('/cache-game-16/Data'),
          saveDir: path.resolve('/cache-game-16/Save'),
          langDataDir: null,
        },
        'Save01.rvdata2',
        { fsPromises: vfs.customFs.promises }
      );
      expect(loadSpy).toHaveBeenCalledTimes(16);

      // 0 is still a cache hit
      await rpgMakerRgssFormat.metadata({}, game0Paths, 'Save01.rvdata2', {
        fsPromises: vfs.customFs.promises,
      });
      expect(loadSpy).toHaveBeenCalledTimes(16);

      // 1 was evicted, so reading 1 triggers a reload
      await rpgMakerRgssFormat.metadata(
        {},
        {
          exeDir: path.resolve('/cache-game-1'),
          dataDir: path.resolve('/cache-game-1/Data'),
          saveDir: path.resolve('/cache-game-1/Save'),
          langDataDir: null,
        },
        'Save01.rvdata2',
        { fsPromises: vfs.customFs.promises }
      );
      expect(loadSpy).toHaveBeenCalledTimes(17);
    });

    it('resolves capital Data/ for RGSS and preserves www/data for MV/MZ via resolveCandidateDataDir & createSaveEditorService', async () => {
      const rgssExeDir = path.resolve('/rgss-game');
      const rgssSaveDir = path.join(rgssExeDir, 'Save');
      const mvExeDir = path.resolve('/mv-game');
      const mvSaveDir = path.join(mvExeDir, 'www', 'save');

      const vfs = createVirtualFs({
        [path.join(rgssExeDir, 'Data', 'System.rvdata2')]: buildRgssSystemBinary({
          title: 'Service RGSS',
          var1: 'QuestStep',
          sw1: 'HasKey',
        }),
        [path.join(rgssExeDir, 'Data', 'Items.rvdata2')]: buildRgssDbArray('RPG::Item', [
          null,
          'Magic Herb',
        ]),
        [path.join(rgssSaveDir, 'Save01.rvdata2')]: buildRgssSaveBinary(),
        [path.join(mvExeDir, 'www', 'data', 'System.json')]: JSON.stringify({
          gameTitle: 'MV Game',
          variables: [null, 'MvVar'],
          switches: [null, 'MvSw'],
        }),
        [path.join(mvExeDir, 'Data', 'placeholder.txt')]: 'present',
      });

      // (a) RGSS capital Data/ resolution
      const resolvedRgssData = await resolveCandidateDataDir(
        rgssExeDir,
        rgssSaveDir,
        vfs.customFs.promises
      );
      expect(resolvedRgssData).toBe(path.join(rgssExeDir, 'Data'));

      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: async (key: string) =>
            key === 'rgss'
              ? { exePath: path.join(rgssExeDir, 'Game.exe') }
              : { exePath: path.join(mvExeDir, 'Game.exe') },
        },
        saveFolderResolver: {
          resolveSaveFolder: async (exePath: string) =>
            exePath.includes('rgss-game')
              ? { path: rgssSaveDir, engine: 'rpg-maker' }
              : { path: mvSaveDir, engine: 'rpg-maker' },
        },
        fs: vfs.customFs as any,
        fsPromises: vfs.customFs.promises as any,
      });

      const loaded = await service.loadSaveData('rgss', 'Save01.rvdata2');
      expect(loaded.metadata.gameTitle).toBe('Service RGSS');
      expect(loaded.metadata.variables).toContain('QuestStep');
      expect(loaded.metadata.switches).toContain('HasKey');
      expect(loaded.metadata.items).toEqual({ 1: { name: 'Magic Herb' } });

      // (b) MV/MZ www/data preservation even when Data/ exists
      const resolvedMvData = await resolveCandidateDataDir(
        mvExeDir,
        mvSaveDir,
        vfs.customFs.promises
      );
      expect(resolvedMvData).toBe(path.join(mvExeDir, 'www', 'data'));
    });

    it('auto-discovers, caches, and round-trips Unity AES-JSON saves without triggering ES3 prompts', async () => {
      const exeDir = path.resolve('/games/neko-aes');
      const exePath = path.join(exeDir, 'Nekomimi.exe');
      const saveDir = path.join(exeDir, 'Nekomimi_Data', 'Save');
      const metaPath = path.join(
        exeDir,
        'Nekomimi_Data',
        'il2cpp_data',
        'Metadata',
        'global-metadata.dat'
      );

      const fullPassword = 'c7c4yz4554e732983h1q2w3e4r3ds1s334e4dc';
      const key16 = Buffer.from(fullPassword.slice(0, 16), 'utf8');
      const iv = crypto.randomBytes(16);
      const plainJson = '{\r\n  "SaveDataVersion": 3,\r\n  "NowMoney": 500\r\n}';
      const cipher = crypto.createCipheriv('aes-128-cbc', key16, iv);
      const encryptedB64 = Buffer.from(
        Buffer.concat([iv, cipher.update(Buffer.from(plainJson, 'utf8')), cipher.final()]).toString(
          'base64'
        ),
        'utf8'
      );

      // Minimal synthetic IL2CPP v31 global-metadata.dat
      const litChunks = [Buffer.from('UnityEngine', 'utf8'), Buffer.from(fullPassword, 'utf8')];
      const headerSize = 0x20;
      const tableSize = litChunks.length * 8;
      const dataOffset = headerSize + tableSize;
      const dataBuf = Buffer.concat(litChunks);
      const metaBuf = Buffer.alloc(dataOffset + dataBuf.length);
      metaBuf.writeUInt32LE(0xfab11baf, 0x00);
      metaBuf.writeUInt32LE(31, 0x04);
      metaBuf.writeUInt32LE(headerSize, 0x08);
      metaBuf.writeUInt32LE(tableSize, 0x0c);
      metaBuf.writeUInt32LE(dataOffset, 0x10);
      metaBuf.writeUInt32LE(dataBuf.length, 0x14);
      let cursor = 0;
      for (let i = 0; i < litChunks.length; i += 1) {
        metaBuf.writeUInt32LE(litChunks[i].length, headerSize + i * 8);
        metaBuf.writeUInt32LE(cursor, headerSize + i * 8 + 4);
        litChunks[i].copy(metaBuf, dataOffset + cursor);
        cursor += litChunks[i].length;
      }

      const vfs = createVirtualFs({
        [exePath]: Buffer.from('MZ'),
        [metaPath]: metaBuf,
        [path.join(saveDir, 'Nekomimi_Data.json')]: encryptedB64,
      });

      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: vi.fn(async () => ({ exePath, engine: 'Unity' })),
          setGameEs3Password: vi.fn(),
        },
        saveFolderResolver: {
          resolveSaveFolder: vi.fn(async () => ({ path: saveDir, engine: 'unity' })),
        },
        translationsDir: path.resolve('/mock-translations'),
        fs: vfs.customFs as any,
        fsPromises: vfs.customFs.promises as any,
      });

      const loaded = await service.loadSaveData('neko', 'Nekomimi_Data.json');
      expect(loaded.strategy).toBe('unity-aes-json');
      expect(loaded.data.NowMoney).toBe(500);

      const writeRes = await service.writeSaveData({
        gameKey: 'neko',
        fileName: 'Nekomimi_Data.json',
        updates: { 'variables:NowMoney': 12345 },
        options: { isUpdates: true },
      });
      expect(writeRes).toEqual({ ok: true });

      const reloaded = await service.loadSaveData('neko', 'Nekomimi_Data.json');
      expect(reloaded.strategy).toBe('unity-aes-json');
      expect(reloaded.data.NowMoney).toBe(12345);
    });
  });

  describe('Unreal GVAS (.sav) & Wolf RPG (.sav) coexistence', () => {
    function buildSyntheticUe5Gvas(endingCode: number): Buffer {
      const fstr = (s: string) => {
        const body = Buffer.from(s + '\0', 'utf8');
        const len = Buffer.alloc(4);
        len.writeInt32LE(body.length, 0);
        return Buffer.concat([len, body]);
      };
      const i32 = (v: number) => {
        const b = Buffer.alloc(4);
        b.writeInt32LE(v, 0);
        return b;
      };
      const u16 = (v: number) => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(v, 0);
        return b;
      };
      const u32 = (v: number) => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v, 0);
        return b;
      };
      const typeNode = (name: string) => Buffer.concat([fstr(name), i32(0)]);
      return Buffer.concat([
        Buffer.from('GVAS', 'ascii'),
        i32(3),
        i32(522),
        i32(1012),
        u16(5),
        u16(4),
        u16(0),
        u32(33043543),
        fstr('++UE5+Release-5.4'),
        i32(3),
        i32(0),
        fstr('/Game/BP_SaveGame.BP_SaveGame_C'),
        Buffer.from([0x00]),
        fstr('EndingCode'),
        typeNode('IntProperty'),
        i32(4),
        Buffer.from([0x00]),
        i32(endingCode),
        fstr('None'),
      ]);
    }

    function buildSyntheticWolfSav(variables: Record<number, number>): Buffer {
      const seeds = [0x11, 0x22, 0x33];
      const header = Buffer.alloc(20);
      header[0] = seeds[0];
      header[3] = seeds[1];
      header[9] = seeds[2];

      const varCount = 50;
      const payload = Buffer.alloc(8 + varCount * 4);
      payload.writeInt32LE(10, 0);
      payload.writeInt32LE(varCount, 4);
      for (const [idxStr, val] of Object.entries(variables)) {
        const idx = Number.parseInt(idxStr, 10);
        if (!Number.isNaN(idx) && idx >= 0 && idx < varCount) {
          payload.writeInt32LE(val, 8 + idx * 4);
        }
      }

      let sum = 0;
      for (const byte of payload) {
        sum = (sum + byte) & 0xff;
      }
      header[2] = sum;

      const intervals = [1, 2, 5];
      const encrypted = Buffer.from(payload);
      for (let s = 0; s < seeds.length; s++) {
        const interval = intervals[s];
        let currentSeed = seeds[s];
        for (let i = 0; i < encrypted.length; i += interval) {
          currentSeed = Math.imul(currentSeed, 0x343fd) + 0x269ec3;
          currentSeed >>>= 0;
          const keystream = (currentSeed >>> 28) & 7;
          encrypted[i] ^= keystream;
        }
      }

      return Buffer.concat([header, encrypted]);
    }

    it('lists, loads, and surgically updates a UE5 GVAS .sav while preserving header and backup, and keeps Wolf .sav routing intact', async () => {
      const gvasSaveDir = path.resolve('/unreal/Saved/SaveGames');
      const gvasFile = path.join(gvasSaveDir, 'Slot1.sav');
      const gvasOriginal = buildSyntheticUe5Gvas(7);

      const wolfSaveDir = path.resolve('/wolf/Save');
      const wolfFile = path.join(wolfSaveDir, 'SaveData1.sav');
      const wolfOriginal = buildSyntheticWolfSav({ 7: 99900 });

      const vfs = createVirtualFs({
        [gvasFile]: gvasOriginal,
        [wolfFile]: wolfOriginal,
      });

      const gvasEngine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/unreal'),
            saveDir: gvasSaveDir,
            dataDir: path.resolve('/unreal/data'),
            langDataDir: null,
            engine: 'Unreal Engine',
          }),
        })
      );

      expect(await gvasEngine.listSaveFiles('ue5')).toEqual(['Slot1.sav']);

      const loadedGvas = await gvasEngine.loadSave('ue5', 'Slot1.sav');
      expect(loadedGvas.strategy).toBe('unreal-gvas');
      expect(loadedGvas.data.EndingCode).toBe(7);

      const writeRes = await gvasEngine.writeSave(
        'ue5',
        'Slot1.sav',
        { 'variables:EndingCode': 42 },
        { isUpdates: true, createBackup: true }
      );
      expect(writeRes).toEqual({ ok: true });

      const backupPath = path.join(gvasSaveDir, '.yumeshelf-backups', 'Slot1.sav.bak');
      expect(vfs.entries.get(backupPath)?.content).toEqual(gvasOriginal);

      const rewrittenRaw = vfs.entries.get(gvasFile)?.content;
      expect(rewrittenRaw?.subarray(0, 4).toString('ascii')).toBe('GVAS');

      const reloadedGvas = await gvasEngine.loadSave('ue5', 'Slot1.sav');
      expect(reloadedGvas.strategy).toBe('unreal-gvas');
      expect(reloadedGvas.data.EndingCode).toBe(42);

      // Separate Wolf RPG .sav fixture still routes to wolf-sav
      const wolfEngine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/wolf'),
            saveDir: wolfSaveDir,
            dataDir: path.resolve('/wolf/Data'),
            langDataDir: null,
            engine: 'Wolf RPG',
          }),
        })
      );

      expect(await wolfEngine.listSaveFiles('wolf')).toEqual(['SaveData1.sav']);
      const loadedWolf = await wolfEngine.loadSave('wolf', 'SaveData1.sav');
      expect(loadedWolf.strategy).toBe('wolf-sav');
      expect(loadedWolf.data.variables['7']).toBe(99900);
    });

    it('rejects invalid/corrupted Wolf RPG .sav buffers with SaveCodecError instead of returning an empty DTO', async () => {
      const wolfSaveDir = path.resolve('/wolf/Save');
      const corruptedFile = path.join(wolfSaveDir, 'Corrupted.sav');
      const allZeroFile = path.join(wolfSaveDir, 'AllZero.sav');

      const corruptedWolf = buildSyntheticWolfSav({ 7: 99900 });
      corruptedWolf[2] = (corruptedWolf[2] + 1) & 0xff;

      const vfs = createVirtualFs({
        [corruptedFile]: corruptedWolf,
        [allZeroFile]: Buffer.alloc(64, 0x00),
      });

      const wolfEngine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/wolf'),
            saveDir: wolfSaveDir,
            dataDir: path.resolve('/wolf/Data'),
            langDataDir: null,
            engine: 'Wolf RPG',
          }),
        })
      );

      await expect(wolfEngine.loadSave('wolf', 'Corrupted.sav')).rejects.toSatisfy(
        (err: unknown) => err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'
      );
      await expect(wolfEngine.loadSave('wolf', 'AllZero.sav')).rejects.toSatisfy(
        (err: unknown) => err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'
      );
    });
  });

  describe('Unity Utage (save0..N, saveAuto, system) integration', () => {
    it('lists, loads, and surgically updates extensionless Unity Utage saves via SaveDataEngine', async () => {
      const saveDir = path.resolve('/utage-game/Utage/SaveDemo');
      const makeParamSave = (magic: 'Save' | 'Syst', money: string, flag: string) => {
        const dnStr = (s: string) => {
          const b = Buffer.from(s, 'utf8');
          return Buffer.concat([Buffer.from([b.length]), b]);
        };
        const dnI32 = (v: number) => {
          const b = Buffer.alloc(4);
          b.writeInt32LE(v, 0);
          return b;
        };
        const dnI64 = (v: bigint) => {
          const b = Buffer.alloc(8);
          b.writeBigInt64LE(v, 0);
          return b;
        };
        const dnBuf = (b: Buffer) => Buffer.concat([dnI32(b.length), b]);

        const st = Buffer.concat([
          dnI32(0),
          dnI32(2),
          dnStr('Money'),
          dnStr(money),
          dnStr('Cleared'),
          dnStr(flag),
        ]);
        const tbl = Buffer.concat([dnI32(0), dnI32(1), dnStr(''), dnBuf(st)]);
        const pm = Buffer.concat([dnI32(0), dnI32(1), dnStr('Param'), dnBuf(tbl)]);

        const parts: Buffer[] = [Buffer.from(magic, 'ascii'), dnI32(magic === 'Save' ? 10 : 4)];
        if (magic === 'Save') {
          parts.push(dnI64(639311605748453492n), dnBuf(Buffer.from([0x89, 0x50, 0x4e, 0x47])), dnStr('Day 1'));
        }
        parts.push(dnI32(1), dnStr('ParamManagerIoInerface'), dnBuf(pm));
        const uncompressed = Buffer.concat(parts);

        // Literal-only Utage LZSS encoding (100% valid Utage.Compression stream)
        const lzChunks: Buffer[] = [dnI32(uncompressed.length)];
        for (let off = 0; off < uncompressed.length; off += 128) {
          const slice = uncompressed.subarray(off, Math.min(off + 128, uncompressed.length));
          lzChunks.push(Buffer.from([slice.length - 1]), slice);
        }
        const compressed = Buffer.concat(lzChunks);
        const key = Buffer.from('InputOriginalKey', 'utf8');
        const out = Buffer.from(compressed);
        for (let i = 0; i < out.length; i += 1) {
          if (out[i] !== 0) {
            const b = key[i % key.length]!;
            out[i] = (out[i]! ^ b) === 0 ? b : out[i]! ^ b;
          }
        }
        return out;
      };

      const save3Buf = makeParamSave('Save', '500', 'False');
      const systemBuf = makeParamSave('Syst', '0', 'False');

      const vfs = createVirtualFs({
        [path.join(saveDir, 'save3')]: save3Buf,
        [path.join(saveDir, 'system')]: systemBuf,
      });

      const engine = new SaveDataEngine(
        makeConfig(vfs.customFs, {
          getGamePaths: async () => ({
            exeDir: path.resolve('/utage-game'),
            saveDir,
            dataDir: path.resolve('/utage-game/Game_Data'),
            langDataDir: null,
            engine: 'Unity',
          }),
        })
      );

      expect(await engine.listSaveFiles('utage')).toEqual(['save3', 'system']);

      const loaded = await engine.loadSave('utage', 'save3');
      expect(loaded.strategy).toBe('unity-utage');
      expect(loaded.data.params.Param.Money).toBe(500);
      expect(loaded.data.params.Param.Cleared).toBe(false);

      const writeRes = await engine.writeSave(
        'utage',
        'save3',
        { 'Param:Param//Money': 9999, 'Param:Param//Cleared': true },
        { isUpdates: true, createBackup: true }
      );
      expect(writeRes).toEqual({ ok: true });

      const reloaded = await engine.loadSave('utage', 'save3');
      expect(reloaded.strategy).toBe('unity-utage');
      expect(reloaded.data.params.Param.Money).toBe(9999);
      expect(reloaded.data.params.Param.Cleared).toBe(true);
      expect(reloaded.data.title).toBe('Day 1');
    });
  });

  describe('options.dialects forwarding symmetry, synchronous snapshotting, and non-array stripping (Ticket 01.1.2)', () => {
    function createCustomScoreDialect(): JsonSchemaDialect {
      return {
        id: 'test-custom-score-dialect',
        match: (root) => Object.hasOwn(root, 'customScore') && typeof root.customScore === 'number',
        extract(root, ctx) {
          ctx.setTabLabel('custom_tab', 'Custom Tab');
          ctx.addField('custom_tab', 'score_slot', root.customScore, 0, 'number', 'Custom Score');
        },
        applyDelta(root, tabId, key, rawVal) {
          if (tabId === 'custom_tab' && key === 'score_slot') {
            root.customScore = Number(rawVal);
          }
        },
        applyDeltas(root, entries) {
          for (const entry of entries) {
            if (entry.tabId === 'custom_tab' && entry.key === 'score_slot') {
              root.customScore = Number(entry.rawVal);
            }
          }
        },
      };
    }

    it('forwards options.dialects symmetrically across loadSave and writeSave and preserves in-flight snapshots against mid-flight caller mutation', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot.json');
      const { customFs, entries } = createVirtualFs({
        [saveFile]: JSON.stringify({ customScore: 10 }),
      });

      const customDialect = createCustomScoreDialect();
      let releaseGetGamePaths: (() => void) | null = null;
      const engine = new SaveDataEngine(
        makeConfig(customFs, {
          getGamePaths: vi.fn(async () => {
            if (releaseGetGamePaths) {
              await new Promise<void>((resolve) => {
                const prev = releaseGetGamePaths;
                releaseGetGamePaths = () => {
                  prev?.();
                  resolve();
                };
              });
            }
            return {
              exeDir: path.resolve('/game'),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'generic',
            };
          }),
        })
      );

      // 1. Observable loadSave output comes from customDialect (not GenericJsonDialect fallback)
      const loaded = await engine.loadSave('g1', 'slot.json', { dialects: [customDialect] });
      expect(loaded.tabs).toEqual([{ id: 'custom_tab', label: 'Custom Tab', count: 1 }]);
      expect(loaded.fields).toEqual([
        {
          id: 'custom_tab:score_slot',
          tabId: 'custom_tab',
          key: 'score_slot',
          label: 'Custom Score',
          value: 10,
          type: 'number',
        },
      ]);
      expect(loaded.fields.find((f) => f.id === 'variables:customScore')).toBeUndefined();

      // 2. Symmetrical writeSave persists mutated payload to virtual FS and reads back via customDialect
      const writeRes = await engine.writeSave(
        'g1',
        'slot.json',
        { 'custom_tab:score_slot': 42 },
        { isUpdates: true, createBackup: false, dialects: [customDialect] }
      );
      expect(writeRes).toEqual({ ok: true });
      const persisted = JSON.parse(entries.get(path.resolve(saveFile))!.content!.toString('utf8'));
      expect(persisted).toEqual({ customScore: 42 });

      const reloaded = await engine.loadSave('g1', 'slot.json', { dialects: [customDialect] });
      expect(reloaded.fields.find((f) => f.id === 'custom_tab:score_slot')?.value).toBe(42);

      // 3. Mid-flight caller mutation after initiating loadSave (before getGamePaths resolves)
      const loadDialects = [customDialect];
      releaseGetGamePaths = () => {};
      const loadPromise = engine.loadSave('g1', 'slot.json', { dialects: loadDialects });
      loadDialects.length = 0;
      releaseGetGamePaths();
      releaseGetGamePaths = null;
      const midFlightLoaded = await loadPromise;
      expect(midFlightLoaded.tabs).toEqual([{ id: 'custom_tab', label: 'Custom Tab', count: 1 }]);
      expect(midFlightLoaded.fields.find((f) => f.id === 'custom_tab:score_slot')?.value).toBe(42);

      // 4. Mid-flight caller mutation after initiating writeSave (before getGamePaths resolves)
      const writeDialects = [customDialect];
      releaseGetGamePaths = () => {};
      const writePromise = engine.writeSave(
        'g1',
        'slot.json',
        { 'custom_tab:score_slot': 88 },
        { isUpdates: true, createBackup: false, dialects: writeDialects }
      );
      writeDialects.length = 0;
      releaseGetGamePaths();
      releaseGetGamePaths = null;
      await writePromise;
      const persistedAfterMutated = JSON.parse(
        entries.get(path.resolve(saveFile))!.content!.toString('utf8')
      );
      expect(persistedAfterMutated).toEqual({ customScore: 88 });
    });

    it('strips non-array options.dialects from decodeContext/encodeContext and emits exactly one value-free warning on loadSave and writeSave', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot.json');
      const { customFs, entries } = createVirtualFs({
        [saveFile]: JSON.stringify({ customScore: 10 }),
      });

      let receivedDecodeCtx: Record<string, unknown> | undefined;
      let receivedEncodeCtx: Record<string, unknown> | undefined;
      const spyPureJsonFormat: SaveFormatStrategy = {
        strategy: 'pure-json',
        match(fileName, rawData, jsonData, options) {
          if (options && typeof options === 'object') {
            receivedEncodeCtx = options as Record<string, unknown>;
          }
          return pureJsonFormat.match(fileName, rawData, jsonData, options);
        },
        async decode(rawData, paths) {
          receivedDecodeCtx = paths as Record<string, unknown> | undefined;
          return pureJsonFormat.decode(rawData);
        },
        async encode(jsonData) {
          return pureJsonFormat.encode(jsonData);
        },
      };

      const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
      const logger: EngineLogger = {
        warn(message, context) {
          warnCalls.push({ message, context });
        },
      };

      const engine = new SaveDataEngine(makeConfig(customFs), [spyPureJsonFormat]);
      const nonArrayDialects = {
        secret: 'SECRET_SENTINEL',
      } as unknown as readonly JsonSchemaDialect[];

      // loadSave fallback & single warning
      const loaded = await engine.loadSave('g1', 'slot.json', {
        dialects: nonArrayDialects,
        logger,
      });
      expect(loaded.fields.find((f) => f.id === 'variables:customScore')?.value).toBe(10);
      expect(receivedDecodeCtx).toBeDefined();
      expect(Object.hasOwn(receivedDecodeCtx!, 'dialects')).toBe(false);
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0].message).toBe(
        '[SaveDataEngine] Ignoring non-array options.dialects; falling back to default dialects'
      );
      expect(warnCalls[0].context).toEqual({ rawType: 'object' });
      expect(JSON.stringify(warnCalls)).not.toContain('SECRET_SENTINEL');

      // writeSave fallback & single warning
      warnCalls.length = 0;
      receivedEncodeCtx = undefined;
      const writeRes = await engine.writeSave(
        'g1',
        'slot.json',
        { 'variables:customScore': 99 },
        {
          isUpdates: true,
          createBackup: false,
          dialects: nonArrayDialects,
          logger,
        }
      );
      expect(writeRes).toEqual({ ok: true });
      const persisted = JSON.parse(entries.get(path.resolve(saveFile))!.content!.toString('utf8'));
      expect(persisted).toEqual({ customScore: 99 });
      expect(receivedEncodeCtx).toBeDefined();
      expect(Object.hasOwn(receivedEncodeCtx!, 'dialects')).toBe(false);
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0].message).toBe(
        '[SaveDataEngine] Ignoring non-array options.dialects; falling back to default dialects'
      );
      expect(warnCalls[0].context).toEqual({ rawType: 'object' });
      expect(JSON.stringify(warnCalls)).not.toContain('SECRET_SENTINEL');
    });

    it('preserves sparse holes vs explicit undefined telemetry identically across loadSave and writeSave snapshots', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot.json');
      const { customFs, entries } = createVirtualFs({
        [saveFile]: JSON.stringify({ customScore: 10 }),
      });

      const customDialect = createCustomScoreDialect();
      const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
      const logger: EngineLogger = {
        warn(message, context) {
          warnCalls.push({ message, context });
        },
      };

      const expectedWarnings = [
        {
          message: '[resolveJsonSchemaDialect] Skipping malformed dialect candidate',
          context: {
            index: 0,
            candidateType: 'hole',
            hasMatch: false,
            hasExtract: false,
            hasApplyDelta: false,
          },
        },
        {
          message: '[resolveJsonSchemaDialect] Skipping malformed dialect candidate',
          context: {
            index: 1,
            candidateType: 'undefined',
            hasMatch: false,
            hasExtract: false,
            hasApplyDelta: false,
          },
        },
      ];

      const engine = new SaveDataEngine(makeConfig(customFs));

      // loadSave with sparse hole at 0, explicit undefined at 1, valid customDialect at 2 + mid-flight mutation
      const sparseLoadDialects = new Array<JsonSchemaDialect>(3);
      sparseLoadDialects[1] = undefined as unknown as JsonSchemaDialect;
      sparseLoadDialects[2] = customDialect;

      const loadPromise = engine.loadSave('g1', 'slot.json', {
        dialects: sparseLoadDialects,
        logger,
      });
      sparseLoadDialects.length = 0;
      const loaded = await loadPromise;
      expect(loaded.tabs).toEqual([{ id: 'custom_tab', label: 'Custom Tab', count: 1 }]);
      expect(loaded.fields.find((f) => f.id === 'custom_tab:score_slot')?.value).toBe(10);
      expect(warnCalls).toEqual(expectedWarnings);

      // writeSave with sparse hole at 0, explicit undefined at 1, valid customDialect at 2 + mid-flight mutation
      warnCalls.length = 0;
      const sparseWriteDialects = new Array<JsonSchemaDialect>(3);
      sparseWriteDialects[1] = undefined as unknown as JsonSchemaDialect;
      sparseWriteDialects[2] = customDialect;

      const writePromise = engine.writeSave(
        'g1',
        'slot.json',
        { 'custom_tab:score_slot': 77 },
        {
          isUpdates: true,
          createBackup: false,
          dialects: sparseWriteDialects,
          logger,
        }
      );
      sparseWriteDialects.length = 0;
      const writeRes = await writePromise;
      expect(writeRes).toEqual({ ok: true });
      const persisted = JSON.parse(entries.get(path.resolve(saveFile))!.content!.toString('utf8'));
      expect(persisted).toEqual({ customScore: 77 });
      expect(warnCalls).toEqual(expectedWarnings);
    });
  });

  describe('Host Wrapper Alignment, O(1) findFormat, Engine Context & Log Redaction (03.2.1)', () => {
    const FIXED_UNITY_KEY_LITERAL = '0123456789abcdef0123456789abcdef';
    const FIXED_UNITY_IV_LITERAL = 'fedcba9876543210';
    const SENTINEL_ENGINES: ReadonlyArray<string | undefined> = [
      undefined,
      'user-override',
      '  USER-OVERRIDE  ',
      'unknown',
      '  Unknown  ',
      '',
      '   ',
    ];

    function buildBomBase64FixedIvUnityAesSave(payload: Record<string, unknown>): Buffer {
      const keyBuf = Buffer.from(FIXED_UNITY_KEY_LITERAL, 'utf8');
      const ivBuf = Buffer.from(FIXED_UNITY_IV_LITERAL, 'utf8');
      const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, ivBuf);
      const encrypted = Buffer.concat([
        cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
        cipher.final(),
      ]);
      const b64 = encrypted.toString('base64');
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(b64, 'ascii')]);
    }

    it('routes .bin, .sav, .save, .sgs accurately across findFormat, loadSave, and wire-meta writes', async () => {
      const saveDir = path.resolve('/game/save');
      const unityAesBuf = buildBomBase64FixedIvUnityAesSave({ gold: 250 });
      const bfHeaderBuf = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00]);
      const plainJsonBuf = Buffer.from(JSON.stringify({ hp: 42 }), 'utf8');
      const garbageBuf = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0x05]);

      const { customFs } = createVirtualFs({
        [path.join(saveDir, 'slot.bin')]: unityAesBuf,
        [path.join(saveDir, 'plain.save')]: plainJsonBuf,
        [path.join(saveDir, 'garbage.save')]: garbageBuf,
        [path.join(saveDir, 'garbage.sav')]: garbageBuf,
      });

      const engine = new SaveDataEngine(
        makeConfig(customFs, {
          getGamePaths: vi.fn(async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'Unity',
          })),
        })
      );

      // Unity AES-JSON .bin routes to unity-aes-json (not hijacked by unityMonoBin)
      expect(engine.findFormat('slot.bin', unityAesBuf, undefined, { engine: 'unity' })).toBe(
        unityAesJsonFormat
      );
      const loadedBin = await engine.loadSave('g1', 'slot.bin', {
        unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
      });
      expect(loadedBin.strategy).toBe('unity-aes-json');
      expect(loadedBin.data.gold).toBe(250);

      // .NET BinaryFormatter .sav routes to unityMonoBin
      expect(engine.findFormat('slot.sav', bfHeaderBuf)).toBe(unityMonoBinFormat);

      // Unity plain-JSON .save routes to pure-json
      expect(engine.findFormat('plain.save', plainJsonBuf, undefined, { engine: 'unity' })).toBe(
        pureJsonFormat
      );
      const loadedPlain = await engine.loadSave('g1', 'plain.save');
      expect(loadedPlain.strategy).toBe('pure-json');
      expect(loadedPlain.data.hp).toBe(42);

      // Undecodable garbage .save and .sav in Unity games fail fast with Unsupported save file format
      await expect(engine.loadSave('g1', 'garbage.save')).rejects.toThrow(
        /Unsupported save file format/i
      );
      await expect(engine.loadSave('g1', 'garbage.sav')).rejects.toThrow(
        /Unsupported save file format/i
      );

      // 3rd-argument jsonData wire-meta / $type forwarding on non-surgical writes (rawData = undefined)
      expect(
        engine.findFormat(
          'slot.bin',
          undefined,
          { [UNITY_AES_JSON_WIRE_META]: {} },
          { engine: 'unity' }
        )
      ).toBe(unityAesJsonFormat);
      expect(
        engine.findFormat(
          'slot.save',
          undefined,
          { $type: 'TincDoubleAesJsonSave' },
          { engine: 'unity' }
        )
      ).toBe(tincDoubleAesJsonFormat);
    });

    it('forwards all 4 match arguments on unityMonoBin, renpy, and bakinSgs wrappers', () => {
      const unityAesB64Buf = buildBomBase64FixedIvUnityAesSave({ gold: 10 });
      const bfHeaderBuf = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01]);
      const plainJsonBuf = Buffer.from('{"hp":100}', 'utf8');
      const gvasBuf = Buffer.concat([Buffer.from('GVAS', 'ascii'), Buffer.alloc(32, 0)]);

      expect(
        unityMonoBinFormat.match('slot.bin', unityAesB64Buf, undefined, { engine: 'unity' })
      ).toBe(false);
      expect(unityMonoBinFormat.match('slot.sav', bfHeaderBuf)).toBe(true);

      expect(renpyFormat.match('slot.save', plainJsonBuf, undefined, { engine: 'unity' })).toBe(
        false
      );
      expect(
        renpyFormat.match(
          'slot.save',
          undefined,
          { $type: 'TincDoubleAesJsonSave' },
          { engine: 'unity' }
        )
      ).toBe(false);

      expect(bakinSgsFormat.match('slot.sgs', gvasBuf)).toBe(false);
      expect(bakinSgsFormat.match('slot.sgs')).toBe(true);
    });

    it('resolves default formats in O(1) via a single detectSaveStrategy call while preserving customFormats delegation', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'slot.json');
      const { customFs } = createVirtualFs({
        [saveFile]: JSON.stringify({ gold: 50 }),
      });

      const engine = new SaveDataEngine(makeConfig(customFs));
      const detectSpy = vi.spyOn(YumeEngine, 'detectSaveStrategy');
      try {
        // findFormat: exactly 1 detectSaveStrategy call
        detectSpy.mockClear();
        const fmt = engine.findFormat('slot.json', Buffer.from('{"gold":50}', 'utf8'));
        expect(fmt).toBe(pureJsonFormat);
        expect(detectSpy).toHaveBeenCalledTimes(1);

        // loadSave on pureJson (wrapper lacking .strategy): exactly 1 detectSaveStrategy call
        detectSpy.mockClear();
        const loaded = await engine.loadSave('g1', 'slot.json');
        expect(loaded.strategy).toBe('pure-json');
        expect(detectSpy).toHaveBeenCalledTimes(1);

        // surgical writeSave on pureJson (wrapper lacking .strategy): exactly 1 detectSaveStrategy call
        detectSpy.mockClear();
        const writeRes = await engine.writeSave(
          'g1',
          'slot.json',
          { 'variables:gold': 99 },
          { isUpdates: true, createBackup: false }
        );
        expect(writeRes).toEqual({ ok: true });
        expect(detectSpy).toHaveBeenCalledTimes(1);
      } finally {
        detectSpy.mockRestore();
      }

      // customFormats linear delegation regression guard
      const customMatch = vi.fn(() => true);
      const customStrategy: SaveFormatStrategy = {
        match: customMatch,
        decode: vi.fn(async () => ({ custom: true })),
        encode: vi.fn(async () => Buffer.from('{}', 'utf8')),
      };
      const customEngine = new SaveDataEngine(makeConfig(customFs), [customStrategy]);
      const sampleBuf = Buffer.from('abc', 'utf8');
      const sampleJson = { a: 1 };
      const sampleOpts = { engine: 'custom' };
      expect(customEngine.findFormat('custom.xyz', sampleBuf, sampleJson, sampleOpts)).toBe(
        customStrategy
      );
      expect(customMatch).toHaveBeenCalledWith('custom.xyz', sampleBuf, sampleJson, sampleOpts);
    });

    it.each(SENTINEL_ENGINES)(
      'preserves caller options.engine and strips sentinel/undefined paths.engine (%j) across all four SaveDataEngine context-merge sites',
      async (sentinel) => {
        const saveDir = path.resolve('/game/save');
        const saveFile = path.join(saveDir, 'Save_Slot_1.sav');
        const { customFs, entries } = createVirtualFs({
          [saveFile]: buildBomBase64FixedIvUnityAesSave({ gold: 100 }),
        });

        const sentinelConfig = makeConfig(customFs, {
          getGamePaths: vi.fn(async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: sentinel,
          })),
        });

        // 1. loadSave decodeContext
        const engine = new SaveDataEngine(sentinelConfig);
        const loaded = await engine.loadSave('g1', 'Save_Slot_1.sav', {
          engine: 'unity',
          unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
        });
        expect(loaded.strategy).toBe('unity-aes-json');
        expect(loaded.data.gold).toBe(100);

        // 2. surgical writeSave encodeContext + codecOptions + codecOptions.paths
        let capturedOptions: SaveCodecOptions | undefined;
        const origApply = YumeEngine.applySaveUpdates.bind(YumeEngine);
        const applySpy = vi
          .spyOn(YumeEngine, 'applySaveUpdates')
          .mockImplementation(async (strategy, rawBuffer, updates, opts) => {
            capturedOptions = opts;
            return origApply(strategy, rawBuffer, updates, opts);
          });
        try {
          const writeRes = await engine.writeSave(
            'g1',
            'Save_Slot_1.sav',
            { 'variables:gold': 777 },
            {
              isUpdates: true,
              createBackup: false,
              engine: 'unity',
              unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
            }
          );
          expect(writeRes).toEqual({ ok: true });
          expect(capturedOptions?.engine).toBe('unity');
          expect(Object.hasOwn(capturedOptions?.paths ?? {}, 'engine')).toBe(false);

          const reloadedAfterSurgical = await engine.loadSave('g1', 'Save_Slot_1.sav', {
            engine: 'unity',
            unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
          });
          expect(reloadedAfterSurgical.data.gold).toBe(777);
        } finally {
          applySpy.mockRestore();
        }

        // 3. non-surgical writeSave encodeContext via customFormats seam
        let receivedMatchOptions: any;
        let receivedEncodeCtx: any;
        const customFormat: SaveFormatStrategy = {
          match(_fileName, _raw, _json, opts) {
            receivedMatchOptions = opts;
            return true;
          },
          async decode() {
            return {};
          },
          async encode(jsonData, ctx) {
            receivedEncodeCtx = ctx;
            return Buffer.from(JSON.stringify(jsonData), 'utf8');
          },
        };
        const customEngine = new SaveDataEngine(sentinelConfig, [customFormat]);
        const nonSurgicalRes = await customEngine.writeSave(
          'g1',
          'Save_Slot_1.sav',
          { gold: 888 },
          { isUpdates: false, createBackup: false, engine: 'unity' }
        );
        expect(nonSurgicalRes).toEqual({ ok: true });
        expect(receivedMatchOptions?.engine).toBe('unity');
        expect(receivedEncodeCtx?.engine).toBe('unity');
        expect(JSON.parse(entries.get(path.resolve(saveFile))!.content!.toString('utf8'))).toEqual({
          gold: 888,
        });
      }
    );

    it('retains non-sentinel custom engine labels (Godot), round-trips non-surgical Unity AES writes, and loads GZip ES3 Save01.dat under user-override', async () => {
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'Save_Slot_1.sav');
      const es3DatFile = path.join(saveDir, 'Save01.dat');
      const gzippedEs3 = zlib.gzipSync(
        Buffer.from('{"hp":{"__type":"System.Int32","value":100}}', 'utf8')
      );

      const { customFs } = createVirtualFs({
        [saveFile]: buildBomBase64FixedIvUnityAesSave({ gold: 100 }),
        [es3DatFile]: gzippedEs3,
      });

      // Positive non-sentinel retention control ('Godot') on customFormats non-surgical writeSave
      let receivedMatchOptions: any;
      let receivedEncodeCtx: any;
      const customFormat: SaveFormatStrategy = {
        match(_fileName, _raw, _json, opts) {
          receivedMatchOptions = opts;
          return true;
        },
        async decode() {
          return {};
        },
        async encode(jsonData, ctx) {
          receivedEncodeCtx = ctx;
          return Buffer.from(JSON.stringify(jsonData), 'utf8');
        },
      };
      const godotEngine = new SaveDataEngine(
        makeConfig(customFs, {
          getGamePaths: vi.fn(async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'Godot',
          })),
        }),
        [customFormat]
      );
      await godotEngine.writeSave(
        'g1',
        'Save_Slot_1.sav',
        { hp: 50 },
        { isUpdates: false, createBackup: false }
      );
      expect(receivedMatchOptions?.engine).toBe('Godot');
      expect(receivedEncodeCtx?.engine).toBe('Godot');

      // Real default SaveDataEngine non-surgical writeSave round-trip with Unity AES fixture
      const { customFs: aesFs } = createVirtualFs({
        [saveFile]: buildBomBase64FixedIvUnityAesSave({ gold: 100 }),
        [es3DatFile]: gzippedEs3,
      });
      const defaultEngine = new SaveDataEngine(
        makeConfig(aesFs, {
          getGamePaths: vi.fn(async () => ({
            exeDir: path.resolve('/game'),
            saveDir,
            dataDir: path.resolve('/game/data'),
            langDataDir: null,
            engine: 'user-override',
          })),
        })
      );

      let matchedKey: UnityAesKeyDescriptor | undefined;
      const initialLoaded = await defaultEngine.loadSave('g1', 'Save_Slot_1.sav', {
        engine: 'unity',
        unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
        onUnityAesKeyMatched: (desc) => {
          matchedKey = desc;
        },
      });
      expect(matchedKey).toBeDefined();
      const decodedPayload = initialLoaded.data;
      decodedPayload.gold = 888;
      const writeRes = await defaultEngine.writeSave('g1', 'Save_Slot_1.sav', decodedPayload, {
        isUpdates: false,
        createBackup: false,
        engine: 'unity',
        unityAesKey: matchedKey,
      });
      expect(writeRes).toEqual({ ok: true });
      const reloaded = await defaultEngine.loadSave('g1', 'Save_Slot_1.sav', {
        engine: 'unity',
        unityAesKey: matchedKey,
      });
      expect(reloaded.data.gold).toBe(888);

      // GZip ES3 Save01.dat loadSave under 'user-override' without caller options.engine
      const loadedEs3 = await defaultEngine.loadSave('g1', 'Save01.dat');
      expect(loadedEs3.strategy).toBe('unity-es3');
      expect(loadedEs3.data.hp.value).toBe(100);
    });

    it('resolves effective save engine across all families and wires getGamePaths in createSaveEditorService', async () => {
      for (const fallbackSentinel of ['user-override', 'unknown', '', undefined] as const) {
        expect(resolveEffectiveSaveEngine(fallbackSentinel, 'Unity')).toBe('unity');
        expect(resolveEffectiveSaveEngine(fallbackSentinel, 'Wolf RPG')).toBe('wolf-rpg');
        expect(resolveEffectiveSaveEngine(fallbackSentinel, "Ren'Py")).toBe('renpy');
        expect(resolveEffectiveSaveEngine(fallbackSentinel, 'Unreal Engine')).toBe('unreal');
        expect(resolveEffectiveSaveEngine(fallbackSentinel, '  Godot  ')).toBe('Godot');
        expect(resolveEffectiveSaveEngine(fallbackSentinel, 'unknown')).toBe(fallbackSentinel);
        expect(resolveEffectiveSaveEngine(fallbackSentinel, '')).toBe(fallbackSentinel);
        expect(resolveEffectiveSaveEngine(fallbackSentinel, undefined)).toBe(fallbackSentinel);
        expect(resolveEffectiveSaveEngine(fallbackSentinel, 123)).toBe(fallbackSentinel);
      }
      expect(resolveEffectiveSaveEngine('unity', 'Wolf RPG')).toBe('unity');

      // End-to-end createSaveEditorService integration with saveFolderOverride ('user-override') and 'unknown'
      const saveDir = path.resolve('/game/save');
      const exePath = path.resolve('/game/MyUnityGame.exe');
      const saveFile = path.join(saveDir, 'Save_Slot_1.sav');
      const datFile = path.join(saveDir, 'Save01.dat');
      const gzippedEs3 = zlib.gzipSync(
        Buffer.from('{"hp":{"__type":"System.Int32","value":120}}', 'utf8')
      );

      for (const saveInfoEngine of ['user-override', 'unknown'] as const) {
        const { customFs } = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [saveFile]: buildBomBase64FixedIvUnityAesSave({ gold: 321 }),
          [datFile]: gzippedEs3,
        });

        const service = createSaveEditorService({
          libraryState: {
            getGameRecord: vi.fn(async () => ({
              exePath,
              saveFolderOverride: saveInfoEngine === 'user-override' ? saveDir : undefined,
              engine: 'Unity',
            })),
            setGameEs3Password: vi.fn(async () => {}),
          },
          saveFolderResolver: {
            resolveSaveFolder: vi.fn(async () => ({
              path: saveDir,
              engine: saveInfoEngine,
            })),
          },
          fs: customFs,
          fsPromises: customFs.promises,
        });

        const loadedSav = await service.loadSaveData('g1', 'Save_Slot_1.sav', {
          unityStringLiterals: [FIXED_UNITY_KEY_LITERAL, FIXED_UNITY_IV_LITERAL],
        });
        expect(loadedSav.strategy).toBe('unity-aes-json');
        expect(loadedSav.data.gold).toBe(321);

        const loadedDat = await service.loadSaveData('g1', 'Save01.dat');
        expect(loadedDat.strategy).toBe('unity-es3');
        expect(loadedDat.data.hp.value).toBe(120);
      }
    });

    it('redacts sensitive log keys case-insensitively, strips DANGEROUS_KEYS, preserves sanitized Error causeChain, and handles circular structures', () => {
      const sanitized = sanitizeLoggerContext({
        keyHex: 'aa'.repeat(32),
        KEYHEX: 'bb'.repeat(32),
        ivHex: 'cc'.repeat(16),
        IvHex: 'dd'.repeat(16),
        outerKey: 'secret-outer-key',
        OUTERIV: 'secret-outer-iv',
        innerKey: 'secret-inner-key',
        InnerIv: 'secret-inner-iv',
        utageCryptKey: 'secret-utage',
        es3Password: 'secret-es3',
        usedPassword: 'secret-used',
        USEDPASSWORD: 'secret-used-upper',
        PASSWORD: 'secret-pass',
        nested: {
          KeyHex: 'ee'.repeat(32),
          items: [{ IvHex: 'ff'.repeat(16), safeVal: 'ok' }],
        },
      }) as Record<string, any>;

      for (const k of [
        'keyHex',
        'KEYHEX',
        'ivHex',
        'IvHex',
        'outerKey',
        'OUTERIV',
        'innerKey',
        'InnerIv',
        'utageCryptKey',
        'es3Password',
        'usedPassword',
        'USEDPASSWORD',
        'PASSWORD',
      ]) {
        expect(sanitized[k]).toBe('[REDACTED]');
      }
      expect(sanitized.nested.KeyHex).toBe('[REDACTED]');
      expect(sanitized.nested.items[0].IvHex).toBe('[REDACTED]');
      expect(sanitized.nested.items[0].safeVal).toBe('ok');

      // Prototype-pollution own-property filtering
      const dangerousInput = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2},"safe":"ok"}'
      );
      const cleaned = sanitizeLoggerContext(dangerousInput) as Record<string, unknown>;
      expect(Object.hasOwn(cleaned, '__proto__')).toBe(false);
      expect(Object.hasOwn(cleaned, 'constructor')).toBe(false);
      expect(Object.hasOwn(cleaned, 'prototype')).toBe(false);
      expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      expect(cleaned.safe).toBe('ok');

      // Error with chained { cause } and zero host username leakage
      const rootCause = new Error('ENOENT: C:\\Users\\alice\\Games\\MyGame\\save.sav');
      const outerErr = new Error('Failed reading C:\\Users\\alice\\Games\\MyGame\\save.sav', {
        cause: rootCause,
      });
      const sanitizedErr = sanitizeLoggerContext(outerErr) as Record<string, unknown>;
      expect(sanitizedErr.name).toBe('Error');
      expect(sanitizedErr.causeChain).toBeDefined();
      const serializedErr = JSON.stringify(sanitizedErr);
      expect(serializedErr).not.toContain('alice');
      expect(serializedErr).toContain('<USER_DIR>');

      // Circular object & array handling
      const circularObj: Record<string, unknown> = { label: 'root' };
      circularObj.self = circularObj;
      const circularArr: unknown[] = ['elem'];
      circularArr.push(circularArr);
      const sanitizedCircular = sanitizeLoggerContext({
        obj: circularObj,
        arr: circularArr,
      }) as Record<string, any>;
      expect(sanitizedCircular.obj.self).toBe('[Circular]');
      expect(sanitizedCircular.arr[1]).toBe('[Circular]');
    });
  });

  describe('Unified Raw-Binary ES3-to-AES Fallback, IL2CPP E2E & Custom-Reason Abort Parity (03.2.2)', () => {
    const FIXED_KEY_LITERAL = '0123456789abcdef0123456789abcdef';
    const FIXED_IV_LITERAL = 'fedcba9876543210';
    const USER_PATH_GAME_KEY = 'C:\\Users\\alice\\Games\\MyUnityGame';
    const EXPECTED_SANITIZED_GAME_KEY = '<USER_DIR>\\Games\\MyUnityGame';

    function buildIl2CppMetadata(entries: string[]): Buffer {
      const headerSize = 24;
      const dataChunks: Buffer[] = [];
      const tableBuf = Buffer.alloc(entries.length * 8);
      let cursor = 0;

      for (let i = 0; i < entries.length; i += 1) {
        const raw = Buffer.from(entries[i]!, 'utf8');
        tableBuf.writeUInt32LE(raw.length, i * 8);
        tableBuf.writeUInt32LE(cursor, i * 8 + 4);
        dataChunks.push(raw);
        cursor += raw.length;
      }

      const dataBuf = Buffer.concat(dataChunks);
      const header = Buffer.alloc(headerSize);
      header.writeUInt32LE(0xfab11baf >>> 0, 0x00);
      header.writeUInt32LE(29, 0x04);
      header.writeUInt32LE(headerSize, 0x08);
      header.writeUInt32LE(tableBuf.length, 0x0c);
      header.writeUInt32LE(headerSize + tableBuf.length, 0x10);
      header.writeUInt32LE(dataBuf.length, 0x14);

      return Buffer.concat([header, tableBuf, dataBuf]);
    }

    function encryptRawFixedIvUnityAes(jsonText: string): Buffer {
      const cipher = crypto.createCipheriv(
        'aes-256-cbc',
        Buffer.from(FIXED_KEY_LITERAL, 'utf8'),
        Buffer.from(FIXED_IV_LITERAL, 'utf8')
      );
      return Buffer.concat([cipher.update(Buffer.from(jsonText, 'utf8')), cipher.final()]);
    }

    function encryptBomBase64FixedIvUnityAesText(jsonText: string): Buffer {
      const rawCipher = encryptRawFixedIvUnityAes(jsonText);
      return Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(rawCipher.toString('base64'), 'ascii'),
      ]);
    }

    function assertNoTmpEntries(entries: Map<string, VirtualEntry>) {
      expect([...entries.keys()].some((k) => k.includes('.tmp.'))).toBe(false);
    }

    function assertSanitizedExtractWarn(
      warn: { message: string; context?: Record<string, unknown> },
      expectedOperation: 'loadSave' | 'writeSave'
    ) {
      expect(warn.context?.operation).toBe(expectedOperation);
      expect(warn.context?.gameKey).toBe(EXPECTED_SANITIZED_GAME_KEY);
      expect(warn.context?.code).toBe('EACCES');
      expect(typeof warn.context?.fileName).toBe('string');
      expect(String(warn.context?.error)).toContain('<USER_DIR>');
      expect(String(warn.context?.error)).not.toContain('alice');
      expect(typeof warn.context?.stack).toBe('string');
      expect(String(warn.context?.stack).length).toBeGreaterThan(0);
      expect(String(warn.context?.stack)).toContain('<USER_DIR>');
      expect(String(warn.context?.stack)).not.toContain('alice');
      expect(Array.isArray(warn.context?.causeChain)).toBe(true);
      const chain = warn.context?.causeChain as unknown[];
      expect(chain.length).toBeGreaterThan(0);
      expect(JSON.stringify(chain)).toContain('<USER_DIR>');
      expect(JSON.stringify(chain)).not.toContain('alice');
      expect(JSON.stringify(warn)).not.toContain('alice');
    }

    it('runs virtual IL2CPP Unity E2E (BOM + Base64 + fixed-IV + Fungus Infinity) with single-open global-metadata.dat cache hit', async () => {
      const gameDir = path.resolve('/games/Tonari_no_moratorium');
      const exePath = path.join(gameDir, 'Tonari_no_moratorium.exe');
      const metadataPath = path.join(
        gameDir,
        'Tonari_no_moratorium_Data',
        'il2cpp_data',
        'Metadata',
        'global-metadata.dat'
      );
      const saveDir = path.join(gameDir, 'SaveData');
      const autoPath = path.join(saveDir, 'Save_Auto.sav');
      const slot1Path = path.join(saveDir, 'Save_Slot_1.sav');

      const fungusSaveText =
        '{"saveVersion":1,"savedVariables":[' +
        '{"flowchartName":"MainFlow","key":"Love","variableType":"Integer","intValue":12},' +
        '{"flowchartName":"MainFlow","key":"EndlessTimer","variableType":"Float","floatValue":Infinity}' +
        ']}';

      const vfs = createVirtualFs({
        [exePath]: Buffer.from('MZ', 'ascii'),
        [metadataPath]: buildIl2CppMetadata([
          'unrelated_noise_1',
          FIXED_KEY_LITERAL,
          FIXED_IV_LITERAL,
          'unrelated_noise_2',
        ]),
        [autoPath]: encryptBomBase64FixedIvUnityAesText(fungusSaveText),
        [slot1Path]: encryptBomBase64FixedIvUnityAesText(fungusSaveText),
      });

      const countMetaOpens = () =>
        vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat')).length;

      const service = createSaveEditorService({
        libraryState: {
          getGameRecord: vi.fn(async () => ({
            exePath,
            engine: 'Unity',
          })),
          setGameEs3Password: vi.fn(async () => {}),
        },
        saveFolderResolver: {
          resolveSaveFolder: vi.fn(async () => ({
            path: saveDir,
            engine: 'unity',
          })),
        },
        fs: vfs.customFs,
        fsPromises: vfs.customFs.promises,
      });

      const files = await service.listSaveFiles('tonari');
      expect(files).toEqual(['Save_Auto.sav', 'Save_Slot_1.sav']);

      const autoLoaded = await service.loadSaveData('tonari', 'Save_Auto.sav');
      expect(autoLoaded.strategy).toBe('unity-aes-json');
      expect(countMetaOpens()).toBe(1);
      expect(autoLoaded.tabs.some((t: any) => t.label === 'MainFlow')).toBe(true);

      const loveField = autoLoaded.fields.find((f: any) => f.label === 'Love');
      const timerField = autoLoaded.fields.find((f: any) => f.label === 'EndlessTimer');
      expect(loveField).toBeDefined();
      expect(loveField.value).toBe(12);
      expect(timerField).toBeDefined();
      expect(timerField.value).toBe('Infinity');
      expect(timerField.readOnly).toBe(true);

      // Slot 2 hits unityAesKeyCache without re-opening global-metadata.dat
      const slot1Loaded = await service.loadSaveData('tonari', 'Save_Slot_1.sav');
      expect(slot1Loaded.strategy).toBe('unity-aes-json');
      expect(countMetaOpens()).toBe(1);

      // Surgical writeSaveData updates Love while preserving Infinity and outer UTF-8 BOM
      const writeRes = await service.writeSaveData({
        gameKey: 'tonari',
        fileName: 'Save_Slot_1.sav',
        updates: { [loveField.id]: 99 },
        options: { isUpdates: true, createBackup: false },
      });
      expect(writeRes).toEqual({ ok: true });
      expect(countMetaOpens()).toBe(1);

      const persistedRaw = vfs.entries.get(path.resolve(slot1Path))!.content!;
      expect(persistedRaw[0]).toBe(0xef);
      expect(persistedRaw[1]).toBe(0xbb);
      expect(persistedRaw[2]).toBe(0xbf);

      const reloadedSlot1 = await service.loadSaveData('tonari', 'Save_Slot_1.sav');
      expect(reloadedSlot1.fields.find((f: any) => f.label === 'Love')?.value).toBe(99);
      const reloadedTimer = reloadedSlot1.fields.find((f: any) => f.label === 'EndlessTimer');
      expect(reloadedTimer?.value).toBe('Infinity');
      expect(reloadedTimer?.readOnly).toBe(true);
    });

    it.each(['SaveFile.es3', 'SaveFile.ES3'])(
      'excludes %s from Unity AES fallback, logs sanitized EACCES extraction errors, and enforces cancellation-before-logging symmetrically across loadSave and surgical writeSave',
      async (es3FileName) => {
        const exePath = path.resolve('/game/Il2CppGame.exe');
        const metadataPath = path.resolve(
          '/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat'
        );
        const saveDir = path.resolve('/game/save');
        const saveFile = path.join(saveDir, es3FileName);
        const rawAesBuf = encryptRawFixedIvUnityAes(
          JSON.stringify({ gold: 100, paddingField: 'multi-block-payload-for-es3-guard' })
        );
        expect(rawAesBuf.length).toBeGreaterThanOrEqual(32);

        const buildFixture = () => {
          const vfs = createVirtualFs({
            [exePath]: Buffer.from('MZ', 'ascii'),
            [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
            [saveFile]: Buffer.from(rawAesBuf),
          });
          const countMetaOpens = () =>
            vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
              .length;
          const engine = new SaveDataEngine(
            makeConfig(vfs.customFs, {
              getGamePaths: vi.fn(async () => ({
                exeDir: path.dirname(exePath),
                saveDir,
                dataDir: path.resolve('/game/data'),
                langDataDir: null,
                engine: 'unity',
              })),
            })
          );
          return { vfs, countMetaOpens, engine };
        };

        // 1. Without extraction errors: rejects with ES3_KEY_REQUIRED/INVALID, never invokes Unity AES
        {
          const { vfs, countMetaOpens, engine } = buildFixture();
          const onUnityAesKeyMatched = vi.fn();
          await expect(
            engine.loadSave(USER_PATH_GAME_KEY, es3FileName, {
              exePath,
              fileSystem: adaptFileSystem(vfs.customFs.promises),
              resolveEs3Candidates: async () => [],
              onUnityAesKeyMatched,
            })
          ).rejects.toSatisfy(
            (e: unknown) =>
              e instanceof SaveCodecError &&
              (e.code === 'ES3_KEY_REQUIRED' || e.code === 'ES3_KEY_INVALID')
          );
          expect(onUnityAesKeyMatched).not.toHaveBeenCalled();
          expect(countMetaOpens()).toBe(0);

          await expect(
            engine.writeSave(
              USER_PATH_GAME_KEY,
              es3FileName,
              { 'variables:gold': 555 },
              {
                isUpdates: true,
                createBackup: false,
                exePath,
                fileSystem: adaptFileSystem(vfs.customFs.promises),
                resolveEs3Candidates: async () => [],
                onUnityAesKeyMatched,
              }
            )
          ).rejects.toSatisfy(
            (e: unknown) =>
              e instanceof SaveCodecError &&
              (e.code === 'ES3_KEY_REQUIRED' || e.code === 'ES3_KEY_INVALID')
          );
          expect(onUnityAesKeyMatched).not.toHaveBeenCalled();
          expect(countMetaOpens()).toBe(0);
          expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
          assertNoTmpEntries(vfs.entries);
        }

        // 2. With EACCES + chained cause extraction error: logs sanitized warning and rethrows ES3 error without Unity AES fallback
        {
          const { vfs, countMetaOpens, engine } = buildFixture();
          const onUnityAesKeyMatched = vi.fn();
          const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
          const logger: EngineLogger = {
            warn(message, context) {
              warnCalls.push({ message, context });
            },
          };
          const makeExtractErr = () =>
            Object.assign(
              makeErrno('EACCES', 'EACCES reading C:\\Users\\alice\\Game\\meta.dat'),
              { cause: new Error('inner C:\\Users\\alice\\Game\\sub.dat') }
            );

          await expect(
            engine.loadSave(USER_PATH_GAME_KEY, es3FileName, {
              exePath,
              fileSystem: adaptFileSystem(vfs.customFs.promises),
              logger,
              onUnityAesKeyMatched,
              resolveEs3Candidates: async () => {
                throw makeExtractErr();
              },
            })
          ).rejects.toSatisfy(
            (e: unknown) =>
              e instanceof SaveCodecError &&
              (e.code === 'ES3_KEY_REQUIRED' || e.code === 'ES3_KEY_INVALID')
          );
          expect(onUnityAesKeyMatched).not.toHaveBeenCalled();
          expect(countMetaOpens()).toBe(0);
          expect(warnCalls).toHaveLength(1);
          assertSanitizedExtractWarn(warnCalls[0]!, 'loadSave');

          warnCalls.length = 0;
          await expect(
            engine.writeSave(
              USER_PATH_GAME_KEY,
              es3FileName,
              { 'variables:gold': 555 },
              {
                isUpdates: true,
                createBackup: false,
                exePath,
                fileSystem: adaptFileSystem(vfs.customFs.promises),
                logger,
                onUnityAesKeyMatched,
                resolveEs3Candidates: async () => {
                  throw makeExtractErr();
                },
              }
            )
          ).rejects.toSatisfy(
            (e: unknown) =>
              e instanceof SaveCodecError &&
              (e.code === 'ES3_KEY_REQUIRED' || e.code === 'ES3_KEY_INVALID')
          );
          expect(onUnityAesKeyMatched).not.toHaveBeenCalled();
          expect(countMetaOpens()).toBe(0);
          expect(warnCalls).toHaveLength(1);
          assertSanitizedExtractWarn(warnCalls[0]!, 'writeSave');
          expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
          assertNoTmpEntries(vfs.entries);
        }

        // 3. Cancellation-before-logging guard inside catch (extractErr) for both shouldCancel and signal.abort()
        for (const mode of ['shouldCancel', 'abortSignal'] as const) {
          const { vfs, countMetaOpens, engine } = buildFixture();
          const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
          const logger: EngineLogger = {
            warn(message, context) {
              warnCalls.push({ message, context });
            },
          };

          for (const op of ['loadSave', 'writeSave'] as const) {
            warnCalls.length = 0;
            let cancelled = false;
            const controller = new AbortController();
            const resolveEs3Candidates = async () => {
              if (mode === 'shouldCancel') {
                cancelled = true;
              } else {
                controller.abort();
              }
              throw makeErrno('EACCES', 'EACCES reading C:\\Users\\alice\\Game\\meta.dat');
            };
            const commonOpts = {
              exePath,
              fileSystem: adaptFileSystem(vfs.customFs.promises),
              logger,
              resolveEs3Candidates,
              ...(mode === 'shouldCancel'
                ? { shouldCancel: () => cancelled }
                : { signal: controller.signal }),
            };

            const promise =
              op === 'loadSave'
                ? engine.loadSave(USER_PATH_GAME_KEY, es3FileName, commonOpts)
                : engine.writeSave(
                    USER_PATH_GAME_KEY,
                    es3FileName,
                    { 'variables:gold': 555 },
                    { ...commonOpts, isUpdates: true, createBackup: false }
                  );

            await expect(promise).rejects.toSatisfy(
              (e: unknown) => e instanceof Error && e.name === 'AbortError'
            );
            expect(warnCalls).toHaveLength(0);
            expect(countMetaOpens()).toBe(0);
            expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
            assertNoTmpEntries(vfs.entries);
          }
        }
      }
    );

    it('recovers raw-binary Save01.dat from unity-es3 to unity-aes-json symmetrically across loadSave and surgical writeSave (with metadata, dialect snapshotting, ES3 password persistence guard, and sanitized extraction warnings)', async () => {
      const exePath = path.resolve('/game/Il2CppGame.exe');
      const metadataPath = path.resolve(
        '/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat'
      );
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'Save01.dat');
      const rawAesBuf = encryptRawFixedIvUnityAes(
        JSON.stringify({ gold: 100, customScore: 42, paddingField: 'raw-binary-unity-aes-save' })
      );

      // A. createSaveEditorService: explicit ES3 password is NOT persisted when loadSaveData recovers into unity-aes-json
      {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const setGameEs3Password = vi.fn(async () => {});
        const service = createSaveEditorService({
          libraryState: {
            getGameRecord: vi.fn(async () => ({ exePath, engine: 'Unity' })),
            setGameEs3Password,
          },
          saveFolderResolver: {
            resolveSaveFolder: vi.fn(async () => ({ path: saveDir, engine: 'unity' })),
          },
          fs: vfs.customFs,
          fsPromises: vfs.customFs.promises,
        });

        const loaded = await service.loadSaveData('g1', 'Save01.dat', {
          password: 'wrong-manual-es3-password',
        });
        expect(loaded.strategy).toBe('unity-aes-json');
        expect(loaded.metadata?.gameTitle).toBe('Unity Encrypted JSON');
        expect(loaded.data.gold).toBe(100);
        expect(setGameEs3Password).not.toHaveBeenCalled();
      }

      // B. Absent resolveEs3Candidates + custom options.dialects snapshot (with mid-flight mutation) across loadSave & surgical writeSave
      {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const customDialect: JsonSchemaDialect = {
          id: 'custom-score-fallback',
          match: (root) => typeof root.customScore === 'number',
          extract: (root, ctx) => {
            ctx.setTabLabel('custom_tab', 'Custom Tab');
            ctx.addField('custom_tab', 'score_slot', root.customScore as number, 0, 'number', 'Score Slot');
          },
          applyDelta: (root, tabId, key, rawVal) => {
            if (tabId === 'custom_tab' && key === 'score_slot') {
              root.customScore = Number(rawVal);
            }
          },
        };
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );

        const loadDialects = [customDialect];
        const loadPromise = engine.loadSave('g1', 'Save01.dat', {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          dialects: loadDialects,
        });
        loadDialects.length = 0;
        const loaded = await loadPromise;
        expect(loaded.strategy).toBe('unity-aes-json');
        expect(loaded.metadata?.gameTitle).toBe('Unity Encrypted JSON');
        expect(loaded.tabs).toEqual([{ id: 'custom_tab', label: 'Custom Tab', count: 1 }]);
        expect(loaded.fields.find((f) => f.id === 'custom_tab:score_slot')?.value).toBe(42);

        const writeDialects = [customDialect];
        const writePromise = engine.writeSave(
          'g1',
          'Save01.dat',
          { 'custom_tab:score_slot': 314 },
          {
            isUpdates: true,
            createBackup: false,
            exePath,
            fileSystem: adaptFileSystem(vfs.customFs.promises),
            dialects: writeDialects,
          }
        );
        writeDialects.length = 0;
        expect(await writePromise).toEqual({ ok: true });

        const reloaded = await engine.loadSave('g1', 'Save01.dat', {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          dialects: [customDialect],
        });
        expect(reloaded.fields.find((f) => f.id === 'custom_tab:score_slot')?.value).toBe(314);
      }

      // C. resolveEs3Candidates throws EACCES + chained cause on Save01.dat: logs sanitized warning & recovers into unity-aes-json on BOTH loadSave and surgical writeSave
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const resolveEs3Candidates = async () => {
          throw Object.assign(
            makeErrno('EACCES', 'EACCES reading C:\\Users\\alice\\Game\\meta.dat'),
            { cause: new Error('inner C:\\Users\\alice\\Game\\sub.dat') }
          );
        };

        if (op === 'loadSave') {
          const loaded = await engine.loadSave(USER_PATH_GAME_KEY, 'Save01.dat', {
            exePath,
            fileSystem: adaptFileSystem(vfs.customFs.promises),
            logger,
            resolveEs3Candidates,
          });
          expect(loaded.strategy).toBe('unity-aes-json');
          expect(loaded.data.gold).toBe(100);
          expect(countMetaOpens()).toBe(1);
          expect(warnCalls).toHaveLength(1);
          assertSanitizedExtractWarn(warnCalls[0]!, 'loadSave');
        } else {
          const res = await engine.writeSave(
            USER_PATH_GAME_KEY,
            'Save01.dat',
            { 'variables:gold': 777 },
            {
              isUpdates: true,
              createBackup: false,
              exePath,
              fileSystem: adaptFileSystem(vfs.customFs.promises),
              logger,
              resolveEs3Candidates,
            }
          );
          expect(res).toEqual({ ok: true });
          expect(countMetaOpens()).toBe(1);
          expect(warnCalls).toHaveLength(1);
          assertSanitizedExtractWarn(warnCalls[0]!, 'writeSave');

          const reloaded = await engine.loadSave(USER_PATH_GAME_KEY, 'Save01.dat', {
            exePath,
            fileSystem: adaptFileSystem(vfs.customFs.promises),
          });
          expect(reloaded.data.gold).toBe(777);
        }
      }
    });

    it('handles UNITY_AES_KEY_NOT_FOUND warning/rethrow, resolveEs3Candidates AbortError, post-ES3 fallback AbortError, and non-key-not-found PARSE_FAILED errors symmetrically across loadSave and surgical writeSave', async () => {
      const exePath = path.resolve('/game/Il2CppGame.exe');
      const metadataPath = path.resolve(
        '/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat'
      );
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'Save01.dat');
      const rawAesBuf = encryptRawFixedIvUnityAes(
        JSON.stringify({ gold: 100, paddingField: 'raw-binary-unity-aes-save' })
      );

      // 1. UNITY_AES_KEY_NOT_FOUND logs sanitized warning and rethrows initialErr without mutating vfs.entries
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata(['non_matching_literal_1', 'non_matching_literal_2']),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const promise =
          op === 'loadSave'
            ? engine.loadSave(USER_PATH_GAME_KEY, 'Save01.dat', {
                exePath,
                fileSystem: adaptFileSystem(vfs.customFs.promises),
                logger,
                resolveEs3Candidates: async () => [],
              })
            : engine.writeSave(
                USER_PATH_GAME_KEY,
                'Save01.dat',
                { 'variables:gold': 777 },
                {
                  isUpdates: true,
                  createBackup: false,
                  exePath,
                  fileSystem: adaptFileSystem(vfs.customFs.promises),
                  logger,
                  resolveEs3Candidates: async () => [],
                }
              );

        await expect(promise).rejects.toSatisfy(
          (e: unknown) =>
            e instanceof SaveCodecError &&
            (e.code === 'ES3_KEY_REQUIRED' || e.code === 'ES3_KEY_INVALID')
        );
        expect(warnCalls).toHaveLength(1);
        expect(warnCalls[0]!.context?.operation).toBe(op);
        expect(warnCalls[0]!.context?.gameKey).toBe(EXPECTED_SANITIZED_GAME_KEY);
        expect(warnCalls[0]!.context?.code).toBe('UNITY_AES_KEY_NOT_FOUND');
        expect(JSON.stringify(warnCalls[0])).not.toContain('alice');
        expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
        assertNoTmpEntries(vfs.entries);
      }

      // 2. resolveEs3Candidates throws AbortError -> propagates with countMetaOpens() === 0
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const onUnityAesKeyMatched = vi.fn();
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
        const opts = {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          onUnityAesKeyMatched,
          resolveEs3Candidates: async () => {
            throw abortErr;
          },
        };
        const promise =
          op === 'loadSave'
            ? engine.loadSave('g1', 'Save01.dat', opts)
            : engine.writeSave(
                'g1',
                'Save01.dat',
                { 'variables:gold': 777 },
                { ...opts, isUpdates: true, createBackup: false }
              );
        await expect(promise).rejects.toBe(abortErr);
        expect(onUnityAesKeyMatched).not.toHaveBeenCalled();
        expect(countMetaOpens()).toBe(0);
      }

      // 3. Post-ES3 fallback AbortError (controller.abort() inside vfs.promises.open)
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const controller = new AbortController();
        const origOpen = vfs.promises.open.getMockImplementation()!;
        vfs.promises.open.mockImplementation(async (p: string, flags?: string) => {
          if (String(p).endsWith('global-metadata.dat')) {
            controller.abort();
          }
          return origOpen(p, flags);
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const opts = {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          signal: controller.signal,
          logger,
          resolveEs3Candidates: async () => [],
        };
        const promise =
          op === 'loadSave'
            ? engine.loadSave('g1', 'Save01.dat', opts)
            : engine.writeSave(
                'g1',
                'Save01.dat',
                { 'variables:gold': 777 },
                { ...opts, isUpdates: true, createBackup: false }
              );
        await expect(promise).rejects.toSatisfy(
          (e: unknown) => e instanceof Error && e.name === 'AbortError'
        );
        expect(countMetaOpens()).toBe(1);
        expect(warnCalls).toHaveLength(0);
        expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
        assertNoTmpEntries(vfs.entries);
      }

      // 4. Non-UNITY_AES_KEY_NOT_FOUND error (PARSE_FAILED thrown in onUnityAesKeyMatched) propagates strictly unchanged
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const sentinelErr = new SaveCodecError('Simulated fallback parse failure', 'PARSE_FAILED');
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const opts = {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          logger,
          resolveEs3Candidates: async () => [],
          onUnityAesKeyMatched: () => {
            throw sentinelErr;
          },
        };
        let caught: unknown;
        try {
          if (op === 'loadSave') {
            await engine.loadSave('g1', 'Save01.dat', opts);
          } else {
            await engine.writeSave(
              'g1',
              'Save01.dat',
              { 'variables:gold': 777 },
              { ...opts, isUpdates: true, createBackup: false }
            );
          }
        } catch (err) {
          caught = err;
        }
        expect(caught).toBe(sentinelErr);
        expect(countMetaOpens()).toBe(1);
        expect(warnCalls).toHaveLength(0);
        expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
        assertNoTmpEntries(vfs.entries);
      }
    });

    it('normalizes custom-reason AbortSignal ("user-cancelled") across all three decomposed recovery branches symmetrically for loadSave and surgical writeSave', async () => {
      const exePath = path.resolve('/game/Il2CppGame.exe');
      const metadataPath = path.resolve(
        '/game/Il2CppGame_Data/il2cpp_data/Metadata/global-metadata.dat'
      );
      const saveDir = path.resolve('/game/save');
      const saveFile = path.join(saveDir, 'Save01.dat');
      const rawAesBuf = encryptRawFixedIvUnityAes(
        JSON.stringify({ gold: 100, paddingField: 'raw-binary-unity-aes-save' })
      );

      const assertCustomAbort = (err: unknown) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).name).toBe('AbortError');
        expect((err as Error & { cause?: unknown }).cause).toBe('user-cancelled');
      };

      // Branch 1: Extraction branch (resolveEs3Candidates throws EACCES AND returns [] after controller.abort('user-cancelled'))
      for (const extractOutcome of ['throw', 'returnEmpty'] as const) {
        for (const op of ['loadSave', 'writeSave'] as const) {
          const vfs = createVirtualFs({
            [exePath]: Buffer.from('MZ', 'ascii'),
            [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
            [saveFile]: Buffer.from(rawAesBuf),
          });
          const countMetaOpens = () =>
            vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
              .length;
          const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
          const logger: EngineLogger = {
            warn(message, context) {
              warnCalls.push({ message, context });
            },
          };
          const controller = new AbortController();
          const engine = new SaveDataEngine(
            makeConfig(vfs.customFs, {
              getGamePaths: vi.fn(async () => ({
                exeDir: path.dirname(exePath),
                saveDir,
                dataDir: path.resolve('/game/data'),
                langDataDir: null,
                engine: 'unity',
              })),
            })
          );
          const opts = {
            exePath,
            fileSystem: adaptFileSystem(vfs.customFs.promises),
            signal: controller.signal,
            logger,
            resolveEs3Candidates: async () => {
              controller.abort('user-cancelled');
              if (extractOutcome === 'throw') {
                throw makeErrno('EACCES', 'EACCES reading meta');
              }
              return [];
            },
          };

          let caught: unknown;
          try {
            if (op === 'loadSave') {
              await engine.loadSave('g1', 'Save01.dat', opts);
            } else {
              await engine.writeSave(
                'g1',
                'Save01.dat',
                { 'variables:gold': 777 },
                { ...opts, isUpdates: true, createBackup: false }
              );
            }
          } catch (err) {
            caught = err;
          }
          assertCustomAbort(caught);
          expect(warnCalls).toHaveLength(0);
          expect(countMetaOpens()).toBe(0);
          expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
          assertNoTmpEntries(vfs.entries);
        }
      }

      // Branch 2: Post-ES3 Unity AES fallback branch (controller.abort('user-cancelled') inside vfs.promises.open)
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const controller = new AbortController();
        const origOpen = vfs.promises.open.getMockImplementation()!;
        vfs.promises.open.mockImplementation(async (p: string, flags?: string) => {
          if (String(p).endsWith('global-metadata.dat')) {
            controller.abort('user-cancelled');
          }
          return origOpen(p, flags);
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const opts = {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          signal: controller.signal,
          logger,
          resolveEs3Candidates: async () => [],
        };

        let caught: unknown;
        try {
          if (op === 'loadSave') {
            await engine.loadSave('g1', 'Save01.dat', opts);
          } else {
            await engine.writeSave(
              'g1',
              'Save01.dat',
              { 'variables:gold': 777 },
              { ...opts, isUpdates: true, createBackup: false }
            );
          }
        } catch (err) {
          caught = err;
        }
        assertCustomAbort(caught);
        expect(countMetaOpens()).toBe(1);
        expect(warnCalls).toHaveLength(0);
        expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
        assertNoTmpEntries(vfs.entries);
      }

      // Branch 3: Post-tryUnityAesFallback resolution cancellation (controller.abort('user-cancelled') inside onUnityAesKeyMatched)
      for (const op of ['loadSave', 'writeSave'] as const) {
        const vfs = createVirtualFs({
          [exePath]: Buffer.from('MZ', 'ascii'),
          [metadataPath]: buildIl2CppMetadata([FIXED_KEY_LITERAL, FIXED_IV_LITERAL]),
          [saveFile]: Buffer.from(rawAesBuf),
        });
        const countMetaOpens = () =>
          vfs.promises.open.mock.calls.filter(([p]) => String(p).endsWith('global-metadata.dat'))
            .length;
        const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
        const logger: EngineLogger = {
          warn(message, context) {
            warnCalls.push({ message, context });
          },
        };
        const controller = new AbortController();
        const engine = new SaveDataEngine(
          makeConfig(vfs.customFs, {
            getGamePaths: vi.fn(async () => ({
              exeDir: path.dirname(exePath),
              saveDir,
              dataDir: path.resolve('/game/data'),
              langDataDir: null,
              engine: 'unity',
            })),
          })
        );
        const opts = {
          exePath,
          fileSystem: adaptFileSystem(vfs.customFs.promises),
          signal: controller.signal,
          logger,
          resolveEs3Candidates: async () => [],
          onUnityAesKeyMatched: () => {
            controller.abort('user-cancelled');
          },
        };

        let caught: unknown;
        try {
          if (op === 'loadSave') {
            await engine.loadSave('g1', 'Save01.dat', opts);
          } else {
            await engine.writeSave(
              'g1',
              'Save01.dat',
              { 'variables:gold': 777 },
              { ...opts, isUpdates: true, createBackup: false }
            );
          }
        } catch (err) {
          caught = err;
        }
        assertCustomAbort(caught);
        expect(warnCalls).toHaveLength(0);
        expect(countMetaOpens()).toBe(1);
        expect(vfs.entries.get(path.resolve(saveFile))?.content?.equals(rawAesBuf)).toBe(true);
        assertNoTmpEntries(vfs.entries);
      }
    });
  });
});
