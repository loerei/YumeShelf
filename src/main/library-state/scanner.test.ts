/// <reference types="node" />
// @ts-ignore
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DANGEROUS_RECORD_KEYS,
  isSafeRecordKey,
  isPlainObject as sharedIsPlainObject,
} from '../../shared/object-guards';
import {
  normalizeLibraryConfigShape,
  WRAPPER_DIRECTORY_NAMES,
  buildGameKey,
  getFolderBaseName,
  getLeafFolderName,
  isPlainObject,
  clampLibraryMaxDepth,
  collectGameCandidates,
  collectGameCandidatesDetailed,
  type LibraryConfig,
} from './scanner';

describe('scanner & normalizeLibraryConfigShape (Ticket 01.4.1.1)', () => {
  let warnSpy: any;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe('exports and re-exports', () => {
    it('exports WRAPPER_DIRECTORY_NAMES set containing wrapper folders', () => {
      expect(WRAPPER_DIRECTORY_NAMES).toBeInstanceOf(Set);
      expect(WRAPPER_DIRECTORY_NAMES.has('app')).toBe(true);
      expect(WRAPPER_DIRECTORY_NAMES.has('bin')).toBe(true);
      expect(WRAPPER_DIRECTORY_NAMES.has('game')).toBe(true);
      expect(WRAPPER_DIRECTORY_NAMES.has('win64')).toBe(true);
      expect(WRAPPER_DIRECTORY_NAMES.has('linux64')).toBe(true);
      expect(WRAPPER_DIRECTORY_NAMES.has('x86_64')).toBe(true);
    });

    it('re-exports buildGameKey, getFolderBaseName, and getLeafFolderName matching pure-string signature', () => {
      expect(typeof buildGameKey).toBe('function');
      expect(typeof getFolderBaseName).toBe('function');
      expect(typeof getLeafFolderName).toBe('function');
      expect(getLeafFolderName).toBe(getFolderBaseName);

      expect(buildGameKey('D:/Games', 'D:/Games/Sub/Game1', 'win32')).toBe('Sub/Game1');
      expect(getFolderBaseName('D:/Games/Sub')).toBe('Sub');
      expect(getLeafFolderName('D:/Games/Sub/')).toBe('Sub');
    });
  });

  describe('normalizeLibraryConfigShape default shape & folderAliases guarantee', () => {
    it('guarantees folderAliases is {} when input is empty or omitted', () => {
      const config = normalizeLibraryConfigShape({});
      expect(config.folderAliases).toEqual({});
      expect(config.libraryPaths).toEqual([]);
      expect(config.libraryPath).toBe('');
      expect(config.maxDepth).toBe(5);
      expect(config.autoLaunch).toBe(false);
      expect(config.minimizeToTray).toBe(false);
      expect(config.titleDisplayMode).toBe('metadata');
    });

    it('guarantees folderAliases is {} when input config is null, undefined, or non-object', () => {
      expect(normalizeLibraryConfigShape(null).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape(undefined).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape('invalid').folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape(123).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape([]).folderAliases).toEqual({});
    });

    it('guarantees folderAliases is {} when folderAliases in config is non-object', () => {
      expect(normalizeLibraryConfigShape({ folderAliases: null }).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape({ folderAliases: 'not-object' }).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape({ folderAliases: [] }).folderAliases).toEqual({});
      expect(normalizeLibraryConfigShape({ folderAliases: 123 }).folderAliases).toEqual({});
    });
  });

  describe('libraryPaths filtering & deduplication', () => {
    it('filters out canonical filesystem root paths unconditionally and logs structured warning', () => {
      const input = {
        libraryPaths: ['/', 'C:', 'C:/', 'c:\\', 'D:/Games', 'd:\\'],
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.libraryPaths).toEqual(['D:/Games']);
      expect(warnSpy).toHaveBeenCalledWith(
        '[SECURITY][CONFIG] Blocked configuration of filesystem root as library path:',
        expect.objectContaining({ targetPath: expect.any(String) })
      );
    });

    it('filters out POSIX root / on Linux and logs structured warning', () => {
      const input = { libraryPaths: ['/', '/home/user/games'] };
      const result = normalizeLibraryConfigShape(input, 'linux');
      expect(result.libraryPaths).toEqual(['/home/user/games']);
      expect(warnSpy).toHaveBeenCalledWith(
        '[SECURITY][CONFIG] Blocked configuration of filesystem root as library path:',
        { targetPath: '/' }
      );
    });

    it('filters out paths containing illegal control characters or null bytes and logs warning', () => {
      const input = {
        libraryPaths: [
          'D:/Games\0Evil',
          'D:/Games\nLine',
          'D:/Games\rCarriage',
          'D:/Games/Valid',
          '',
          '   ',
          123 as any,
        ],
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.libraryPaths).toEqual(['D:/Games/Valid']);
      expect(warnSpy).toHaveBeenCalledWith(
        '[SECURITY][CONFIG_PATH_INJECTION] Omitted invalid library path containing illegal characters:',
        expect.objectContaining({ path: expect.any(String) })
      );
    });

    it('deduplicates redundant libraryPaths using canonical Set while preserving authentic casing and path separators', () => {
      const input = {
        libraryPaths: [
          'D:\\Games\\Visual Novels\\',
          'd:/games/visual novels',
          'D:\\GAMES\\VISUAL NOVELS///',
          'E:/OtherGames/',
        ],
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.libraryPaths).toEqual([
        'D:\\Games\\Visual Novels',
        'E:/OtherGames',
      ]);
      expect(result.libraryPath).toBe('D:\\Games\\Visual Novels');
    });

    it('falls back to singular libraryPath when libraryPaths is not provided', () => {
      const input = { libraryPath: 'D:\\MyGames\\' };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.libraryPaths).toEqual(['D:\\MyGames']);
      expect(result.libraryPath).toBe('D:\\MyGames');
    });
  });

  describe('folderAliases prototype pollution sanitization', () => {
    it('rejects raw prototype pollution keys (__proto__, constructor, prototype)', () => {
      const rawObj = JSON.parse(
        '{"__proto__": {"polluted": true}, "constructor": "bad", "prototype": "bad", "D:/Games": "Normal"}'
      );
      const result = normalizeLibraryConfigShape({ folderAliases: rawObj }, 'win32');
      expect(result.folderAliases).toEqual({ 'd:/games': 'Normal' });
      expect((Object.prototype as any).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(result.folderAliases, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(result.folderAliases, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(result.folderAliases, 'prototype')).toBe(false);
    });

    it('rejects relative/case-variant/trailing-slash prototype pollution bypasses (./__proto__, foo/../constructor, __PROTO__, prototype/)', () => {
      const input = {
        folderAliases: {
          './__proto__': 'bad',
          'foo/../constructor': 'bad',
          '__PROTO__': 'bad',
          'prototype/': 'bad',
          'D:/Games/VN': 'Visual Novels',
        },
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.folderAliases).toEqual({ 'd:/games/vn': 'Visual Novels' });
      expect((Object.prototype as any).bad).toBeUndefined();
    });

    it('ignores non-own inherited Object properties', () => {
      const proto = { inheritedAlias: 'should-not-exist' };
      const aliasObj = Object.create(proto);
      aliasObj['D:/Games/Sub'] = 'Custom Sub';

      const result = normalizeLibraryConfigShape({ folderAliases: aliasObj }, 'win32');
      expect(result.folderAliases).toEqual({ 'd:/games/sub': 'Custom Sub' });
      expect(result.folderAliases?.['inheritedalias']).toBeUndefined();
    });
  });

  describe('folderAliases string value sanitization', () => {
    it('bounds alias values to a maximum of 255 characters', () => {
      const longName = 'A'.repeat(300);
      const input = {
        folderAliases: {
          'D:/Games/Sub': longName,
        },
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.folderAliases?.['d:/games/sub']).toBe('A'.repeat(255));
    });

    it('strips non-printable and control characters [\\r\\n\\t\\x00-\\x1f] from alias values', () => {
      const input = {
        folderAliases: {
          'D:/Games/Sub': 'My\r\n\tSpecial\x00Name\x1f!',
        },
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.folderAliases?.['d:/games/sub']).toBe('MySpecialName!');
    });

    it('prunes empty or whitespace-only alias values', () => {
      const input = {
        folderAliases: {
          'D:/Games/Empty': '',
          'D:/Games/Whitespace': '   ',
          'D:/Games/OnlyControl': '\r\n\t\x00',
          'D:/Games/Valid': 'Valid Folder',
        },
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.folderAliases).toEqual({ 'd:/games/valid': 'Valid Folder' });
    });

    it('prunes invalid, empty, or control-character containing keys', () => {
      const input = {
        folderAliases: {
          '': 'Empty Key',
          '   ': 'Whitespace Key',
          'D:/Games/\0bad': 'Null Byte Key',
          'D:/Games/\nbad': 'Newline Key',
          'D:/Games/Valid': 'Valid Folder',
        },
      };
      const result = normalizeLibraryConfigShape(input, 'win32');
      expect(result.folderAliases).toEqual({ 'd:/games/valid': 'Valid Folder' });
    });

    it('defensively prunes non-string values without throwing TypeError', () => {
      const input = {
        folderAliases: {
          'D:/Games/Number': 12345 as any,
          'D:/Games/Boolean': true as any,
          'D:/Games/Null': null as any,
          'D:/Games/Object': { name: 'Nested' } as any,
          'D:/Games/Array': ['Bad'] as any,
          'D:/Games/Valid': 'Good',
        },
      };
      expect(() => {
        const result = normalizeLibraryConfigShape(input, 'win32');
        expect(result.folderAliases).toEqual({ 'd:/games/valid': 'Good' });
      }).not.toThrow();
    });

    it('canonically indexes keys via normalizePathForPlatform stripping non-root trailing slashes', () => {
      const input = {
        folderAliases: {
          'D:\\Games\\SubFolder\\': 'Sub Name',
          '/home/user/games/': 'User Games',
        },
      };
      const resultWin = normalizeLibraryConfigShape(input, 'win32');
      expect(resultWin.folderAliases?.['d:/games/subfolder']).toBe('Sub Name');

      const resultLinux = normalizeLibraryConfigShape(input, 'linux');
      expect(resultLinux.folderAliases?.['/home/user/games']).toBe('User Games');
    });
  });

  describe('collectGameCandidatesDetailed I/O error surfacing', () => {
    const makeDirent = (name: string, isDir: boolean) => ({
      name,
      isDirectory: () => isDir,
      isFile: () => !isDir,
    });

    it('sets hadRootError = true and records libraryPath in unreadableDirs when root readdir throws', async () => {
      for (const code of ['EACCES', 'EBUSY', 'EIO', 'ENOENT']) {
        const mockFs = {
          readdir: vi.fn(async () => {
            const err: any = new Error(`${code}: cannot read`);
            err.code = code;
            throw err;
          }),
        };
        const result = await collectGameCandidatesDetailed(mockFs, 'D:\\Games', 'D:\\Games', 0, 5, 'win32');
        expect(result.candidates).toEqual([]);
        expect(result.hadRootError).toBe(true);
        expect(result.unreadableDirs).toEqual(['D:\\Games']);

        const legacy = await collectGameCandidates(mockFs, 'D:\\Games', 'D:\\Games', 0, 5, 'win32');
        expect(legacy).toEqual([]);
      }
    });

    it('propagates nested unreadableDirs across Case A, Case B (direct, wrapper, plain), and Case C', async () => {
      const makeMockFs = (tree: Record<string, any[] | Error>) => ({
        readdir: vi.fn(async (dirPath: string) => {
          const normalized = dirPath.replace(/\\/g, '/');
          const entry = tree[normalized];
          if (entry instanceof Error) throw entry;
          if (!entry) return [];
          return entry;
        }),
      });

      const err = Object.assign(new Error('EACCES'), { code: 'EACCES' });

      // Case A (N >= 2 nested candidates + 1 unreadable dir)
      const caseAFs = makeMockFs({
        '/lib': [makeDirent('GameA', true), makeDirent('GameB', true), makeDirent('LockedDir', true)],
        '/lib/GameA': [makeDirent('GameA.exe', false)],
        '/lib/GameB': [makeDirent('GameB.exe', false)],
        '/lib/LockedDir': err,
      });
      const resA = await collectGameCandidatesDetailed(caseAFs, '/lib', '/lib', 0, 5, 'win32');
      expect(resA.hadRootError).toBe(false);
      expect(resA.candidates).toHaveLength(2);
      expect(resA.unreadableDirs.map(p => p.replace(/\\/g, '/'))).toEqual(['/lib/LockedDir']);

      // Case B: 1 nested candidate + directCandidate + 1 unreadable dir
      const caseBDirectFs = makeMockFs({
        '/lib': [makeDirent('ParentGame', true)],
        '/lib/ParentGame': [makeDirent('parent.exe', false), makeDirent('data', true), makeDirent('secret', true)],
        '/lib/ParentGame/data': [makeDirent('helper.exe', false)],
        '/lib/ParentGame/secret': err,
      });
      const resBDirect = await collectGameCandidatesDetailed(caseBDirectFs, '/lib', '/lib', 0, 5, 'win32');
      expect(resBDirect.hadRootError).toBe(false);
      expect(resBDirect.candidates).toHaveLength(1);
      expect(resBDirect.candidates[0].folderPath.replace(/\\/g, '/')).toBe('/lib/ParentGame');
      expect(resBDirect.unreadableDirs.map(p => p.replace(/\\/g, '/'))).toEqual(['/lib/ParentGame/secret']);

      // Case B: wrapper promotion (Game/bin -> Game) + unreadable sibling
      const caseBWrapperFs = makeMockFs({
        '/lib': [makeDirent('WrappedGame', true)],
        '/lib/WrappedGame': [makeDirent('bin', true), makeDirent('locked', true)],
        '/lib/WrappedGame/bin': [makeDirent('Game.exe', false)],
        '/lib/WrappedGame/locked': err,
      });
      const resBWrapper = await collectGameCandidatesDetailed(caseBWrapperFs, '/lib', '/lib', 0, 5, 'win32');
      expect(resBWrapper.hadRootError).toBe(false);
      expect(resBWrapper.candidates).toHaveLength(1);
      expect(resBWrapper.candidates[0].folderPath.replace(/\\/g, '/')).toBe('/lib/WrappedGame');
      expect(resBWrapper.unreadableDirs.map(p => p.replace(/\\/g, '/'))).toEqual(['/lib/WrappedGame/locked']);

      // Case C: directCandidate + unreadable subdir
      const caseCFs = makeMockFs({
        '/lib': [makeDirent('LeafGame', true)],
        '/lib/LeafGame': [makeDirent('game.exe', false), makeDirent('locked', true)],
        '/lib/LeafGame/locked': err,
      });
      const resC = await collectGameCandidatesDetailed(caseCFs, '/lib', '/lib', 0, 5, 'win32');
      expect(resC.hadRootError).toBe(false);
      expect(resC.candidates).toHaveLength(1);
      expect(resC.unreadableDirs.map(p => p.replace(/\\/g, '/'))).toEqual(['/lib/LeafGame/locked']);
    });
  });
});

describe('shared object-guards', () => {
  it('exposes DANGEROUS_RECORD_KEYS containing prototype-pollution keys', () => {
    expect(DANGEROUS_RECORD_KEYS.has('__proto__')).toBe(true);
    expect(DANGEROUS_RECORD_KEYS.has('constructor')).toBe(true);
    expect(DANGEROUS_RECORD_KEYS.has('prototype')).toBe(true);
    expect(DANGEROUS_RECORD_KEYS.size).toBe(3);
  });

  it('validates keys with isSafeRecordKey', () => {
    expect(isSafeRecordKey('')).toBe(false);
    expect(isSafeRecordKey(null)).toBe(false);
    expect(isSafeRecordKey(undefined)).toBe(false);
    expect(isSafeRecordKey(123)).toBe(false);
    expect(isSafeRecordKey('__proto__')).toBe(false);
    expect(isSafeRecordKey('constructor')).toBe(false);
    expect(isSafeRecordKey('prototype')).toBe(false);
    expect(isSafeRecordKey('game-1')).toBe(true);
    expect(isSafeRecordKey('safe_key')).toBe(true);
  });

  it('distinguishes plain objects from arrays, null, and primitives with isPlainObject', () => {
    expect(sharedIsPlainObject(null)).toBe(false);
    expect(sharedIsPlainObject(undefined)).toBe(false);
    expect(sharedIsPlainObject([])).toBe(false);
    expect(sharedIsPlainObject('str')).toBe(false);
    expect(sharedIsPlainObject(42)).toBe(false);
    expect(sharedIsPlainObject(true)).toBe(false);
    expect(sharedIsPlainObject({})).toBe(true);
    expect(sharedIsPlainObject({ a: 1 })).toBe(true);
    expect(sharedIsPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject).toBe(sharedIsPlainObject);
  });
});
